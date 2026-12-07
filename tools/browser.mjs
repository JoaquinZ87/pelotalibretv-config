// Navegador real (Chromium) para las recetas con "render": hace lo mismo que el navegador invisible
// de la app (BrowserRenderer.kt): abre la agenda, espera a que el sitio la arme y la lee.
//
// - Usa el Chromium del sistema (CHROME_PATH, /usr/bin/chromium, google-chrome) o el de Playwright.
// - Sale por un proxy local que resuelve con DNS público: muchos ISP bloquean estos dominios por DNS.
// - TLS laxo a propósito (como SiteHttp): varios sitios sirven la cadena incompleta.

import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { existsSync } from 'node:fs';
import { promises as dnsPromises, lookup as systemLookup } from 'node:dns';

const UA = 'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
export const RENDER_LIMITS = { timeoutMs: 25000, defaultTimeoutMs: 15000, settleMs: 5000, scriptChars: 20000, readyChars: 2000, resultChars: 4000000 };

const resolver = new dnsPromises.Resolver({ timeout: 5000, tries: 2 });
resolver.setServers(['1.1.1.1', '8.8.8.8']);
const publicLookup = (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    resolver.resolve4(hostname).then(addresses => {
        if (options?.all) callback(null, addresses.map(address => ({ address, family: 4 })));
        else callback(null, addresses[0], 4);
    }, () => systemLookup(hostname, options, callback));
};

export function startProxy(port = 0) {
    const server = createServer((req, res) => {
        // Proxy HTTP plano (sitios por http://).
        let target;
        try { target = new URL(req.url); } catch { res.writeHead(400).end(); return; }
        const upstream = httpRequest({ host: target.hostname, port: target.port || 80, path: target.pathname + target.search,
            method: req.method, headers: req.headers, lookup: publicLookup }, response => {
            res.writeHead(response.statusCode || 502, response.headers);
            response.pipe(res);
        });
        upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
        req.pipe(upstream);
    });
    server.on('connect', (req, socket, head) => {
        const [host, port] = req.url.split(':');
        const upstream = connect({ host, port: Number(port) || 443, lookup: publicLookup }, () => {
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
    });
    return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function chromePath() {
    const candidates = [process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
    return candidates.find(path => path && existsSync(path));
}

let session;
export async function browser() {
    if (session) return session;
    let chromium;
    try { ({ chromium } = await import('playwright-core')); } catch {
        throw new Error('falta playwright-core (npm ci)');
    }
    const proxy = await startProxy();
    const executablePath = chromePath();
    const instance = await chromium.launch({
        executablePath, headless: true,
        args: ['--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
        proxy: { server: `http://127.0.0.1:${proxy.address().port}` },
    }).catch(error => { proxy.close(); throw new Error(`no se pudo abrir Chromium (${executablePath || 'playwright'}): ${error.message.split('\n')[0]}`); });
    session = { instance, proxy };
    return session;
}

export async function closeBrowser() {
    if (!session) return;
    await session.instance.close().catch(() => { });
    session.proxy.close();
    session = undefined;
}

async function newPage(timezoneId = 'America/Argentina/Buenos_Aires') {
    const { instance } = await browser();
    // Hora de Argentina, como el TV: hay sitios que muestran la agenda ya convertida a la hora local.
    const context = await instance.newContext({ userAgent: UA, ignoreHTTPSErrors: true, locale: 'es-AR', timezoneId, viewport: { width: 1280, height: 720 } });
    // Igual que la app: sin imágenes ni fuentes (más liviano); los popups se cierran.
    await context.route('**/*', route => ['image', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue());
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) popup.close().catch(() => { }); });
    return { context, page };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Abre `url`, espera `render.ready` (expresión JS que da verdadero cuando la agenda está armada) o,
 * sin ready, a que cargue y pasen `settleMs`; después devuelve el HTML ya armado o, si hay
 * `render.script` (cuerpo de función que devuelve objeto/array), el JSON que devuelve.
 */
export async function renderPage(url, render = {}, { timezoneId } = {}) {
    const timeoutMs = Math.min(render.timeoutMs || RENDER_LIMITS.defaultTimeoutMs, RENDER_LIMITS.timeoutMs);
    const settleMs = Math.min(render.settleMs ?? 1500, RENDER_LIMITS.settleMs);
    const { context, page } = await newPage(timezoneId);
    const started = Date.now();
    try {
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(error => {
            throw new Error(`no cargó: ${error.message.split('\n')[0]}`);
        });
        let ready = false;
        while (Date.now() - started < timeoutMs) {
            ready = await page.evaluate(expression => {
                try { return expression ? !!(0, eval)(expression) : document.readyState === 'complete'; } catch { return false; }
            }, render.ready || '').catch(() => false);
            if (ready) break;
            await sleep(500);
        }
        if (!ready) return { ok: false, url: page.url(), status: response?.status(), detail: render.ready ? `nunca se cumplió ready (${render.ready})` : 'la página no terminó de cargar' };
        await sleep(settleMs);
        const body = render.script
            ? await page.evaluate(code => JSON.stringify((new Function(code))()), render.script)
            : await page.content();
        if (typeof body !== 'string' || body === 'null' || body === undefined) return { ok: false, url: page.url(), detail: 'el script no devolvió datos' };
        if (body.length > RENDER_LIMITS.resultChars) return { ok: false, url: page.url(), detail: 'resultado demasiado grande' };
        return { ok: true, url: page.url(), status: response?.status(), body, ms: Date.now() - started };
    } catch (error) {
        return { ok: false, url: page.url(), detail: error.message.split('\n')[0] };
    } finally {
        await context.close().catch(() => { });
    }
}

/**
 * ¿Esta señal abre un reproductor? Abre el embed (con el Referer de la agenda) y espera hasta
 * `timeoutMs` a ver un pedido de video (.m3u8/.mpd/.mp4/.ts) o un <video> con fuente.
 */
export async function probePlayer(embedUrl, referer, timeoutMs = 25000) {
    const { context, page } = await newPage();
    const media = [];
    const onRequest = request => {
        const u = request.url();
        if (/\.(m3u8|mpd|mp4|ts|m4s)(\?|$)/i.test(u) || /mpegurl|dash\+xml/i.test(request.headers()['accept'] || '')) media.push(u);
    };
    context.on('request', onRequest);
    try {
        await page.goto(embedUrl, { referer, waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => { });
        const started = Date.now();
        while (Date.now() - started < timeoutMs && !media.length) {
            // Mismo empujón que la app: play() a los <video> del documento y de iframes same-origin.
            for (const frame of page.frames()) {
                await frame.evaluate(() => { document.querySelectorAll('video').forEach(v => { v.muted = true; v.play?.().catch(() => { }); }); }).catch(() => { });
            }
            const hasVideo = await Promise.all(page.frames().map(frame => frame.evaluate(() =>
                [...document.querySelectorAll('video')].some(v => v.currentSrc && v.readyState >= 2)).catch(() => false)));
            if (hasVideo.some(Boolean)) { media.push('(video reproduciendo)'); break; }
            await sleep(1000);
        }
        return { ok: media.length > 0, media: [...new Set(media)].slice(0, 3), frames: page.frames().map(f => f.url()).filter(u => u.startsWith('http')).slice(0, 6) };
    } finally {
        context.off('request', onRequest);
        await context.close().catch(() => { });
    }
}
