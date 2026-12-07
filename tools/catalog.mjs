#!/usr/bin/env node
// Herramienta de mantenimiento del catálogo firmado de PelotaLibre TV.
//
// El catálogo EDITABLE vive en catalog/v1 … catalog/v4 (uno por motor de la app: manifest.json,
// manifest-v2.json, manifest-v3.json y manifest-v4.json). Cada fuente está "materializada"
// (las recetas van adentro del archivo de la fuente). Se edita eso y GitHub Actions firma y publica.
// Motor 4 (app 0.14+): recetas con "render" = la agenda se lee con un navegador (solo en catalog/v4).
//
//   node tools/catalog.mjs show <id>                 muestra la fuente en cada canal
//   node tools/catalog.mjs mirrors <id> <url>...     pone esas URLs PRIMERO en mirrors (todos los canales)
//   node tools/catalog.mjs set <id> <campo> <json>   cambia un campo (todos los canales), ej: set rustico agendaPath '"/agenda2.php"'
//   node tools/catalog.mjs check [id...] [--json archivo] [--md archivo]
//                                                    chequeo de salud (baja cada agenda y la reconoce con su receta)
//   node tools/catalog.mjs discover <dominio>...      ¿sirve un sitio encontrado en Google? (espejo / agenda nueva / nada)
//   node tools/catalog.mjs try <receta.json> <url>     prueba una receta (nueva o existente) contra una URL
//   node tools/catalog.mjs add <id> (--from <plantilla> | --recipe receta.json) --mirror https://x
//         [--agenda ruta|url] [--name ..] [--platform ..] [--offset n] [--render] [--direct]
//                                                    agrega una fuente nueva (va a la solapa "Nuevas" salvo --direct)
//   node tools/catalog.mjs probe <id> [--max 3]       ¿las señales abren un reproductor? (navegador real)
//   node tools/catalog.mjs promote --health health.json [--days 3]
//                                                    pasa las fuentes de "Nuevas" a su solapa si anduvieron N días
//   node tools/catalog.mjs sync                      regenera catalog/ desde los manifiestos publicados
//   node tools/catalog.mjs publish --key clave.pem   firma y publica los canales que cambiaron (lo usa la Action)

import { readFile, writeFile, mkdir, readdir, rm, rename, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { promises as dnsPromises, lookup as systemLookup } from 'node:dns';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHANNELS = [
    { name: 'v1', manifest: 'manifest.json' },
    { name: 'v2', manifest: 'manifest-v2.json' },
    { name: 'v3', manifest: 'manifest-v3.json' },
    { name: 'v4', manifest: 'manifest-v4.json', engine: 4 },
];
const NEW_PLATFORM = 'Nuevas';
const nuevasPath = join(root, 'nuevas.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
const die = message => { console.error(`ERROR: ${message}`); process.exit(1); };

// ---------- catálogo local ----------

async function loadChannel(channel) {
    const dir = join(root, 'catalog', channel.name);
    const catalog = await readJson(join(dir, 'catalog.json'));
    const sources = [];
    for (const path of catalog.sourceFiles) sources.push({ path: join(dir, path), data: await readJson(join(dir, path)) });
    return { ...channel, dir, catalog, sources };
}

const loadAll = () => Promise.all(CHANNELS.map(loadChannel));

async function liveManifest(channel) {
    if (!existsSync(join(root, channel.manifest))) return null; // canal nuevo, todavía sin publicar
    const envelope = await readJson(join(root, channel.manifest));
    return JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
    return value;
}

function withoutBookkeeping({ revision, sourceFiles, recipeFiles, ...settings }) { return settings; }

// ---------- comandos de edición ----------

async function sync() {
    for (const channel of CHANNELS) {
        const payload = await liveManifest(channel);
        if (!payload) { console.log(`${channel.name}: sin publicar todavía (se deja catalog/${channel.name} como está)`); continue; }
        const dir = join(root, 'catalog', channel.name);
        await rm(dir, { recursive: true, force: true });
        await mkdir(join(dir, 'sources'), { recursive: true });
        const sourceFiles = [];
        for (const file of payload.sourceFiles) {
            const bytes = await readFile(join(root, file.path));
            const sha = createHash('sha256').update(bytes).digest('hex');
            if (sha !== file.sha256) die(`hash distinto en ${file.path}`);
            const source = JSON.parse(bytes.toString('utf8'));
            await writeJson(join(dir, 'sources', `${source.id}.json`), source);
            sourceFiles.push(`sources/${source.id}.json`);
        }
        const { sourceFiles: _, ...settings } = payload;
        await writeJson(join(dir, 'catalog.json'), { ...settings, sourceFiles, recipeFiles: [] });
        console.log(`${channel.name}: ${sourceFiles.length} fuentes desde ${channel.manifest} (revisión ${payload.revision})`);
    }
}

async function forSource(id, change, only) {
    let touched = 0;
    for (const channel of await loadAll()) {
        if (only && channel.name !== only) continue;
        const source = channel.sources.find(s => s.data.id === id);
        if (!source) continue;
        change(source.data, channel);
        await writeJson(source.path, source.data);
        touched++;
        console.log(`${channel.name}: ${JSON.stringify({ mirrors: source.data.mirrors, agendaPath: source.data.agendaPath, sourceUtcOffsetMinutes: source.data.sourceUtcOffsetMinutes })}`);
    }
    if (!touched) die(`no existe la fuente ${id}`);
}

function normalizeMirror(raw) {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) die(`mirror inválido: ${raw}`);
    return `${url.protocol}//${url.host}`;
}

// ---------- chequeo de salud ----------

function jsonPath(document, path) {
    let current = [document];
    for (const token of path.replace(/^\$\.?/, '').split('.').filter(Boolean)) {
        const many = token.endsWith('[*]');
        const key = many ? token.slice(0, -3) : token;
        current = current.flatMap(node => {
            const value = node?.[key];
            if (value === undefined || value === null) return [];
            return many ? (Array.isArray(value) ? value : []) : [value];
        });
    }
    return current;
}

// DNS público propio: muchos ISP (ej. Movistar AR) bloquean estos dominios por DNS y el chequeo
// daría "caído" cuando el sitio anda. También es lo que conviene usar en el TV (DNS privado).
let dispatcher;
async function httpDispatcher() {
    if (dispatcher) return dispatcher;
    const { Agent } = await import('undici');
    const resolver = new dnsPromises.Resolver({ timeout: 5000, tries: 2 });
    resolver.setServers(['1.1.1.1', '8.8.8.8']);
    const lookup = (hostname, options, callback) => {
        resolver.resolve4(hostname).then(addresses => {
            if (options?.all) callback(null, addresses.map(address => ({ address, family: 4 })));
            else callback(null, addresses[0], 4);
        }, () => systemLookup(hostname, options, callback));
    };
    // rejectUnauthorized=false A PROPÓSITO: varios sitios sirven la cadena TLS incompleta (igual que SiteHttp).
    dispatcher = new Agent({ connect: { lookup, rejectUnauthorized: false } });
    return dispatcher;
}

async function fetchPage(url) {
    let target = url;
    for (let hop = 0; hop < 4; hop++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25000);
        let response;
        try {
            const { fetch: undiciFetch } = await import('undici');
            response = await undiciFetch(target, { dispatcher: await httpDispatcher(), headers: { 'User-Agent': UA, 'Accept-Language': 'es-AR,es;q=0.9' }, redirect: 'follow', signal: controller.signal });
        } finally { clearTimeout(timer); }
        const body = await response.text();
        // Igual que SiteHttp: seguir stubs chicos de redirección meta/JS.
        if (body.length < 4096) {
            const next = body.match(/http-equiv=["']?refresh["']?[^>]*url=([^"'>\s]+)/i)?.[1] ||
                body.match(/(?:window\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i)?.[1];
            if (next) { target = new URL(next, response.url).toString(); continue; }
        }
        return { status: response.status, finalUrl: response.url, body };
    }
    throw new Error('demasiadas redirecciones');
}

// Igual que RecipeEngine.requestUrl: request.path (si existe) pisa agendaPath y, si es absoluta, también el mirror.
function agendaUrl(source, mirror) {
    const path = (typeof source.agendaRecipe === 'object' && source.agendaRecipe?.request?.path) || source.agendaPath || '/';
    return new URL(path, mirror.replace(/\/$/, '') + '/').toString();
}

// Baja la agenda como lo hace la app: con el navegador si la receta tiene "render", si no por HTTP.
async function loadAgenda(recipe, url) {
    if (recipe?.render) {
        const { renderPage } = await import('./browser.mjs');
        const page = await renderPage(url, recipe.render);
        if (!page.ok) {
            const error = new Error(page.detail || 'el navegador no pudo leer la agenda');
            error.loadedButNotReady = /ready|script|no terminó/.test(page.detail || '');
            throw error;
        }
        return { status: page.status ?? 200, finalUrl: page.url, body: page.body, rendered: true, ms: page.ms };
    }
    return fetchPage(url);
}

async function checkMirror(source, mirror, cheerio) {
    const url = agendaUrl(source, mirror);
    let page;
    try { page = await loadAgenda(source.agendaRecipe, url); } catch (error) {
        if (error.loadedButNotReady) return { mirror, url, state: 'redesigned', detail: `navegador: ${error.message}` };
        return { mirror, url, state: 'down', detail: String(error.cause?.code || error.cause?.message || error.message) };
    }
    const base = { mirror, url, finalUrl: page.finalUrl, http: page.status, bytes: page.body.length, ...(page.rendered ? { rendered: `${page.ms} ms` } : {}) };
    const text = page.body.slice(0, 200000);
    if (/domain has been seized|dominio (ha sido )?incautado|this domain has been seized/i.test(text)) return { ...base, state: 'seized' };
    if (/just a moment\.\.\.|cf-chl-|checking your browser/i.test(text)) return { ...base, state: 'cloudflare' };
    if (page.status >= 400) return { ...base, state: 'http-error' };
    const recipe = source.agendaRecipe;
    if (!recipe || typeof recipe !== 'object' || recipe.documentDecoder || recipe.request?.follow?.length) {
        return { ...base, state: 'reachable', detail: 'receta con pasos/decodificación: solo se verificó que responde' };
    }
    try {
        if (recipe.format === 'json') {
            const document = JSON.parse(page.body);
            if (!jsonPath(document, recipe.recognize).length) return { ...base, state: 'redesigned', detail: `no matchea ${recipe.recognize}` };
            return { ...base, state: 'ok', events: jsonPath(document, recipe.items).length };
        }
        const $ = cheerio.load(page.body);
        if (!$(recipe.recognize).length) return { ...base, state: 'redesigned', detail: `no matchea ${recipe.recognize}` };
        try { return { ...base, state: 'ok', events: $(recipe.items).length }; } catch {
            return { ...base, state: 'ok', detail: 'formato reconocido; el selector de items es solo-Jsoup y no se contó' };
        }
    } catch (error) {
        return { ...base, state: 'redesigned', detail: `no se pudo leer: ${error.message}` };
    }
}

async function check(args) {
    const cheerio = await import('cheerio');
    const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const wanted = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
    // Una definición por fuente: la del canal más nuevo donde está activa.
    const byId = new Map();
    for (const channel of await loadAll()) {
        const disabled = new Set(channel.catalog.disabledSourceIds || []);
        for (const { data } of channel.sources) {
            if (disabled.has(data.id)) continue;
            byId.set(data.id, { source: data, channels: [...(byId.get(data.id)?.channels || []), channel.name] });
        }
    }
    const results = [];
    for (const [id, { source, channels }] of byId) {
        if (wanted.length && !wanted.includes(id)) continue;
        const mirrors = [];
        for (const mirror of source.mirrors) mirrors.push(await checkMirror(source, mirror, cheerio));
        const firstOk = mirrors.findIndex(m => m.state === 'ok' || m.state === 'reachable');
        const status = firstOk >= 0 && mirrors[firstOk].events === 0 ? 'empty' : firstOk === 0 ? 'ok' : firstOk > 0 ? 'ok-fallback' :
            mirrors.some(m => m.state === 'cloudflare') ? 'unverifiable' : 'broken';
        results.push({ id, name: source.name, channels, agendaPath: source.agendaPath, status, mirrors });
    }
    // empty = responde y el formato matchea pero hay 0 eventos: normal de madrugada; si dura días, sospechar rediseño.
    const icon = { ok: '✅', 'ok-fallback': '🟡', empty: '⚪', unverifiable: '❔', broken: '❌' };
    const lines = [`Chequeo de fuentes — ${new Date().toISOString()}`, ''];
    for (const r of results) {
        lines.push(`${icon[r.status]} **${r.id}** (${r.name}) — ${r.status} · canales ${r.channels.join(',')}`);
        for (const m of r.mirrors) {
            lines.push(`   - ${m.url} → ${m.state}${m.http ? ` HTTP ${m.http}` : ''}` +
                `${m.events !== undefined ? ` · ${m.events} eventos` : ''}${m.finalUrl && m.finalUrl !== m.url ? ` · redirige a ${m.finalUrl}` : ''}${m.detail ? ` · ${m.detail}` : ''}`);
        }
    }
    const markdown = lines.join('\n');
    console.log(markdown);
    if (option('--json')) await writeJson(option('--json'), { checkedAt: new Date().toISOString(), results });
    if (option('--md')) await writeFile(option('--md'), markdown + '\n');
}

// ---------- descubrimiento de sitios nuevos ----------
// Dado un dominio encontrado en Google, prueba rutas típicas de agenda + links de la home contra
// TODAS las recetas conocidas del catálogo. Dice si es: ya conocido, espejo de una fuente existente
// (misma agenda), una agenda nueva que una receta existente ya sabe leer, o nada utilizable.

const COMMON_PATHS = ['/agenda.php', '/agenda.json', '/api/agenda', '/agenda/', '/es/agenda/', '/agenda2/',
    '/agenda2.php', '/live5/', '/agenda-data.php', '/agenda.html', '/wp-admin/admin-ajax.php?action=futbol_agenda_data'];

function applyTransforms(value, transforms = [], baseUrl) {
    for (const step of transforms) {
        if (value === undefined || value === null) value = '';
        value = String(value);
        switch (step.op) {
            case 'trim': value = value.trim(); break;
            case 'query': try { value = new URL(value, baseUrl).searchParams.get(step.value) ?? ''; } catch { value = ''; } break;
            case 'base64': try { value = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { value = ''; } break;
            case 'urlDecode': try { value = decodeURIComponent(value); } catch { } break;
            case 'absolute': try { value = new URL(value, baseUrl).toString(); } catch { } break;
            case 'before': if (value.includes(step.value)) value = value.slice(0, value.indexOf(step.value)); break;
            case 'after': if (value.includes(step.value)) value = value.slice(value.indexOf(step.value) + step.value.length); break;
            case 'replace': value = value.split(step.value).join(step.with ?? step.replacement ?? ''); break;
            case 'default': if (!value) value = step.value; break;
        }
    }
    return typeof value === 'string' ? value.trim() : value;
}

function readField(spec, node, $, format, baseUrl) {
    if (!spec) return '';
    let raw;
    if (format === 'json') {
        raw = spec.select ? jsonPath(node, spec.select)[0] : node;
        if (raw !== null && typeof raw === 'object') raw = '';
    } else {
        const el = spec.select ? $(node).find(spec.select).first() : $(node);
        const read = spec.read || 'text';
        raw = read === 'attr' ? el.attr(spec.attribute) : read === 'ownText'
            ? el.contents().filter((_, n) => n.type === 'text').text() : read === 'data' ? el.attr(`data-${spec.attribute}`) : el.text();
    }
    return applyTransforms(raw ?? '', spec.transforms, baseUrl);
}

function parseWithRecipe(recipe, body, pageUrl, cheerio) {
    if (!recipe || typeof recipe !== 'object' || recipe.documentDecoder || recipe.request?.follow?.length) return null;
    try {
        // Una receta con "render" se aplica sobre lo que devolvió el navegador (HTML armado o JSON del script).
        let items, $, doc;
        if (recipe.format === 'json') {
            doc = JSON.parse(body);
            if (!jsonPath(doc, recipe.recognize).length) return null;
            items = jsonPath(doc, recipe.items);
        } else {
            $ = cheerio.load(body);
            if (!$(recipe.recognize).length) return null;
            items = $(recipe.items).toArray();
        }
        const events = items.slice(0, 300).map(item => {
            const servers = recipe.servers ? (recipe.format === 'json' ? jsonPath(item, recipe.servers.items) : $(item).find(recipe.servers.items).toArray()) : [];
            const urls = servers.map(s => readField(recipe.servers.fields.url, s, $, recipe.format, pageUrl)).filter(u => /^https?:\/\//.test(u));
            return { title: readField(recipe.fields.title, item, $, recipe.format, pageUrl), time: readField(recipe.fields.time, item, $, recipe.format, pageUrl), urls };
        }).filter(e => e.title);
        return events;
    } catch { return null; }
}

const words = title => new Set(title.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !['vs', 'contra', 'liga', 'copa', 'the'].includes(w)));
const similar = (a, b) => { const A = words(a), B = words(b); const inter = [...A].filter(w => B.has(w)).length; return inter / Math.max(1, Math.min(A.size, B.size)); };
const minutes = t => { const m = String(t).match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i); if (!m) return null; let h = +m[1] % 12; if (!m[3]) h = +m[1]; if (/pm/i.test(m[3] || '')) h += 12; return h * 60 + +m[2]; };
const hostsOf = events => [...new Set(events.flatMap(e => e.urls).map(u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; } }).filter(Boolean))];

async function templates() {
    // Una receta por "forma" distinta; preferir la definición del canal más nuevo. Incluye fuentes desactivadas.
    const seen = new Map();
    for (const channel of (await loadAll()).reverse()) {
        const disabled = new Set(channel.catalog.disabledSourceIds || []);
        for (const { data } of channel.sources) {
            const key = JSON.stringify(data.agendaRecipe);
            if (!seen.has(key)) seen.set(key, { source: data, active: !disabled.has(data.id) });
        }
    }
    return [...seen.values()];
}

async function liveAgendas(cheerio) {
    // Agendas actuales de las fuentes activas, para detectar espejos y deducir el huso.
    const out = [];
    for (const { source, active } of await templates()) {
        if (!active) continue;
        for (const mirror of source.mirrors) {
            try {
                const page = await loadAgenda(source.agendaRecipe, agendaUrl(source, mirror));
                const events = page.status < 400 && parseWithRecipe(source.agendaRecipe, page.body, page.finalUrl, cheerio);
                if (events?.length) { out.push({ source, url: page.finalUrl, events }); break; }
            } catch { }
        }
    }
    return out;
}

async function discover(args) {
    const cheerio = await import('cheerio');
    const option = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const inputs = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
    if (!inputs.length) die('Usar discover <dominio|url> [...] [--json archivo]');
    const all = await loadAll();
    const knownHosts = new Map();
    for (const channel of all) for (const { data } of channel.sources) for (const m of data.mirrors) knownHosts.set(new URL(m).hostname.replace(/^www\./, ''), data.id);
    const recipes = await templates();
    console.error('Bajando agendas actuales de las fuentes activas (para comparar)...');
    const live = await liveAgendas(cheerio);
    const report = [];
    for (const input of inputs) {
        const origin = new URL(/^https?:\/\//.test(input) ? input : `https://${input}`).origin;
        const entry = { input, origin };
        report.push(entry);
        let home;
        try { home = await fetchPage(origin + '/'); } catch (error) { entry.verdict = 'no-responde'; entry.detail = String(error.cause?.code || error.message); continue; }
        const finalOrigin = new URL(home.finalUrl).origin;
        entry.finalOrigin = finalOrigin;
        const host = new URL(finalOrigin).hostname.replace(/^www\./, '');
        if (/domain has been seized|this domain has been seized/i.test(home.body)) { entry.verdict = 'incautado'; continue; }
        const ownId = knownHosts.get(host);
        if (ownId && !args.includes('--include-known')) { entry.verdict = `ya-conocido:${ownId}`; continue; }
        const candidates = new Set();
        for (const base of new Set([origin, finalOrigin])) {
            for (const p of COMMON_PATHS) candidates.add(base + p);
            for (const { source } of recipes) if (source.agendaPath) candidates.add(new URL(source.agendaPath, base + '/').toString());
        }
        // Links y endpoints que aparecen en la home (iframes, fetch, window.SITIO.agendaUrl, etc.).
        for (const m of home.body.matchAll(/["'(]((?:https?:)?\/\/[^"'()\s<>]+|\/[^"'()\s<>]*)["')]/g)) {
            const raw = m[1];
            if (!/agenda|\.json|\/api\/|eventos|programacion/i.test(raw) || /\.(css|js|png|webp|jpg|svg|ico)(\?|$)/i.test(raw)) continue;
            try { candidates.add(new URL(raw, finalOrigin + '/').toString()); } catch { }
        }
        const matches = [];
        const responding = [];
        const tryRecipes = (page, render) => {
            for (const { source, active } of recipes) {
                // Con el navegador solo sirven las recetas HTML (las JSON con script son de un sitio puntual).
                if (render && source.agendaRecipe?.format !== 'html') continue;
                const events = parseWithRecipe(source.agendaRecipe, page.body, page.finalUrl, cheerio);
                if (!events?.length) continue;
                matches.push({ url: page.finalUrl, template: source.id, active, render, events: events.length,
                    withSignals: events.filter(e => e.urls.length).length, sample: events.slice(0, 3).map(e => `${e.time} ${e.title}`),
                    embedHosts: hostsOf(events).slice(0, 8), _events: events });
            }
        };
        for (const url of [...candidates].slice(0, 40)) {
            let page;
            try { page = await fetchPage(url); } catch { continue; }
            if (page.status >= 400 || page.body.length < 50) continue;
            if (/<html|<body/i.test(page.body)) responding.push(page.finalUrl);
            tryRecipes(page, false);
        }
        // ¿La agenda la arma el JavaScript del sitio? Abrir la home y las páginas que respondieron
        // en un navegador real y probar las recetas HTML sobre lo que queda armado.
        if (!matches.length && !args.includes('--no-browser')) {
            const { renderPage } = await import('./browser.mjs');
            for (const url of [...new Set([home.finalUrl, ...responding])].slice(0, 5)) {
                const page = await renderPage(url, { settleMs: 2500 });
                if (page.ok) tryRecipes({ body: page.body, finalUrl: page.url }, true);
                if (matches.length) break;
            }
        }
        if (!matches.length) {
            entry.verdict = 'sin-agenda-reconocible';
            entry.hint = /\?r=|eventos\.html|\.m3u8|iframe/i.test(home.body) ? 'la home tiene señales/iframes: puede ser una plantilla nueva (receta nueva, revisar a mano)' : 'parece una guía/blog o un clon sin agenda';
            continue;
        }
        // Preferir plantillas de fuentes activas (las desactivadas pueden tener recetas viejas).
        matches.sort((a, b) => b.withSignals - a.withSignals || b.events - a.events || b.active - a.active);
        const best = matches[0];
        const unique = [...new Map(matches.map(m => [`${m.url}|${m.template}`, m])).values()].slice(0, 5);
        entry.matches = unique.map(({ _events, active, ...m }) => m);
        // ¿Es la MISMA agenda que una fuente existente? (títulos casi iguales)
        let mirrorOf = null, bestOverlap = 0;
        const others = live.filter(l => l.source.id !== ownId);
        for (const l of others) {
            const titlesL = l.events.map(e => e.title);
            const hits = best._events.filter(e => titlesL.some(t => similar(t, e.title) >= 0.8)).length;
            const overlap = hits / Math.max(best._events.length, l.events.length);
            if (overlap > bestOverlap) { bestOverlap = overlap; mirrorOf = l; }
            if (l.url === best.url) { mirrorOf = l; bestOverlap = 1; break; }
        }
        entry.overlapWithExisting = mirrorOf ? { source: mirrorOf.source.id, overlap: Math.round(bestOverlap * 100) / 100 } : null;
        // Huso: diferencia de horas crudas contra fuentes activas en los partidos que coinciden.
        const votes = new Map();
        for (const l of others) for (const e of best._events) {
            const twin = l.events.find(x => similar(x.title, e.title) >= 0.8);
            const a = minutes(e.time), b = twin && minutes(twin.time);
            if (a === null || b === null || b === undefined) continue;
            let diff = a - b; if (diff > 720) diff -= 1440; if (diff < -720) diff += 1440;
            const offset = (l.source.sourceUtcOffsetMinutes ?? 0) + diff;
            if (offset % 30 === 0 && Math.abs(offset) <= 840) votes.set(offset, (votes.get(offset) || 0) + 1);
        }
        const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
        entry.suggestedOffset = ranked.length ? { minutes: ranked[0][0], votes: ranked[0][1], total: [...votes.values()].reduce((s, v) => s + v, 0) } : null;
        const knownEmbeds = new Set(live.flatMap(l => hostsOf(l.events)));
        entry.embedHostsKnown = best.embedHosts.filter(h => knownEmbeds.has(h)).length + '/' + best.embedHosts.length;
        entry.verdict = bestOverlap >= 0.7 ? `espejo-de:${mirrorOf.source.id}` : best.withSignals ? `agenda-nueva:receta-${best.template}${best.render ? '+render' : ''}` : 'agenda-sin-señales';
        if (best.render) {
            // ¿El sitio convierte la hora a la zona del navegador? Abrirlo de nuevo con hora de Tokio y comparar.
            const { renderPage } = await import('./browser.mjs');
            const tokyo = await renderPage(best.url, { settleMs: 2500 }, { timezoneId: 'Asia/Tokyo' });
            const template = recipes.find(r => r.source.id === best.template).source;
            const again = tokyo.ok ? parseWithRecipe(template.agendaRecipe, tokyo.body, tokyo.url, cheerio) || [] : [];
            entry.deviceTime = again.length > 0 && again.slice(0, 5).some((e, i) => e.time && best._events[i] && e.time !== best._events[i].time);
            if (entry.deviceTime) entry.suggestedOffset = { minutes: 'device', votes: 1, total: 1 };
            entry.addHint = `node tools/catalog.mjs add <id> --from ${best.template} --render --mirror ${finalOrigin} --agenda ${best.url} --offset ${entry.deviceTime ? 'device' : (entry.suggestedOffset?.minutes ?? '<huso>')}`;
        }
    }
    for (const e of report) {
        console.log(`\n### ${e.input} → ${e.verdict}${e.finalOrigin && e.finalOrigin !== e.origin ? ` (redirige a ${e.finalOrigin})` : ''}`);
        if (e.detail) console.log(`   ${e.detail}`);
        if (e.hint) console.log(`   ${e.hint}`);
        for (const m of e.matches || []) console.log(`   - ${m.url} · receta de ${m.template}${m.render ? ' (CON NAVEGADOR: agregar con --render)' : ''} · ${m.events} eventos (${m.withSignals} con señal) · embeds ${m.embedHosts.join(', ')}\n     ej: ${m.sample.join(' | ')}`);
        if (e.addHint) console.log(`   para agregarla: ${e.addHint}`);
        if (e.overlapWithExisting) console.log(`   coincidencia con fuentes actuales: ${e.overlapWithExisting.source} ${Math.round(e.overlapWithExisting.overlap * 100)}%`);
        if (e.deviceTime) console.log('   huso: el sitio muestra la hora del aparato (cambia con la zona del navegador) → --offset device');
        else if (e.suggestedOffset) console.log(`   huso sugerido: sourceUtcOffsetMinutes=${e.suggestedOffset.minutes} (${e.suggestedOffset.votes}/${e.suggestedOffset.total} partidos)`);
        if (e.embedHostsKnown) console.log(`   hosts de video ya conocidos: ${e.embedHostsKnown}`);
    }
    if (option('--json')) await writeJson(option('--json'), report);
}

// ---------- fuentes nuevas ----------

const optionOf = args => name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const nowIso = () => new Date().toISOString();
async function loadNuevas() { return existsSync(nuevasPath) ? readJson(nuevasPath) : {}; }

// Resolver genérico para señales que hay que abrir para sacar el reproductor (copiado de las fuentes actuales).
const DEFAULT_RESOLVER = { format: 'html', url: { select: 'iframe#plyr, iframe#streamIframe, iframe#embedIframe, .player iframe, #player iframe, #playerContainer iframe, iframe[allowfullscreen], iframe', read: 'attr', attribute: 'src' } };

async function addSource(args) {
    const option = optionOf(args);
    const id = args[0];
    const from = option('--from'), recipeFile = option('--recipe'), mirror = option('--mirror'), agenda = option('--agenda');
    if (!id || (!from && !recipeFile) || !mirror) die('Usar add <id-nuevo> (--from <fuente-plantilla> | --recipe receta.json) --mirror https://dominio [--agenda ruta|url] [--name "..."] [--platform "..."] [--offset minutos] [--render] [--direct]');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) die('id inválido');
    const origin = normalizeMirror(mirror);
    const ownRecipe = recipeFile ? await readJson(resolve(recipeFile)) : null;
    const all = await loadAll();
    if (all.some(channel => channel.sources.some(s => s.data.id === id))) die(`ya existe ${id}`);
    let added = 0, target = option('--platform');
    // Si la versión más nueva de la receta usa el navegador, la fuente nueva va solo a los canales que lo tienen.
    const newest = ownRecipe || [...all].reverse().map(c => c.sources.find(s => s.data.id === from)?.data.agendaRecipe).find(Boolean);
    const needsBrowser = args.includes('--render') || !!newest?.render;
    for (const channel of all) {
        if (needsBrowser && (channel.engine || 0) < 4) continue; // el navegador existe desde el motor 4 (app 0.14)
        let source;
        if (ownRecipe) {
            source = { id, name: '', platform: '', mirrors: [origin], homePath: '/', agendaPath: '/', sourceUtcOffsetMinutes: 0,
                targetUtcOffsetMinutes: -180, channelsEnabled: false, strategy: 'recipe', agendaRecipe: structuredClone(ownRecipe),
                resolverRecipe: structuredClone(DEFAULT_RESOLVER) };
        } else {
            const template = channel.sources.find(s => s.data.id === from);
            if (!template) continue;
            source = structuredClone(template.data);
            source.id = id;
            source.mirrors = [origin];
            delete source.sourceTimeZone; // el huso es el del sitio nuevo (--offset), no el de la plantilla
        }
        if (args.includes('--render')) source.agendaRecipe.render = { ...(source.agendaRecipe.render || {}) };
        target ||= source.platform || source.name;
        if (!target) die('falta --platform (la solapa donde va a quedar: "Pelota Libre", "Fútbol Libre", "Al Ángulo TV"...)');
        source.name = option('--name') || `${target} (${new URL(origin).hostname.replace(/^www\./, '')})`;
        source.platform = args.includes('--direct') ? target : NEW_PLATFORM;
        if (option('--offset') === 'device') {
            // El sitio muestra la hora ya convertida a la zona del aparato (lo detecta discover).
            if (!source.agendaRecipe.render) die('--offset device solo tiene sentido con --render');
            source.sourceTimeZone = 'device';
        } else if (option('--offset') !== undefined) source.sourceUtcOffsetMinutes = Number(option('--offset'));
        if (!Number.isInteger(source.sourceUtcOffsetMinutes) || Math.abs(source.sourceUtcOffsetMinutes) > 840) die('--offset inválido');
        if (agenda) {
            const url = new URL(agenda, origin + '/');
            if (url.origin === origin) { source.agendaPath = url.pathname + url.search; if (source.agendaRecipe?.request) delete source.agendaRecipe.request.path; }
            else { source.agendaRecipe.request = { ...(source.agendaRecipe.request || {}), path: url.toString() }; }
        } else if (source.agendaRecipe?.request?.path && /^https?:/.test(source.agendaRecipe.request.path)) {
            die(`la plantilla ${from} lee la agenda de ${source.agendaRecipe.request.path}: pasá --agenda con la URL de la agenda del sitio nuevo`);
        }
        const file = `sources/${id}.json`;
        await writeJson(join(channel.dir, file), source);
        channel.catalog.sourceFiles.push(file);
        await writeJson(join(channel.dir, 'catalog.json'), channel.catalog);
        added++;
        console.log(`${channel.name}: agregada ${id} (${source.name}) en la solapa "${source.platform}"`);
    }
    if (!added) die(from ? `no existe la plantilla ${from}` : 'no se agregó en ningún canal');
    if (!args.includes('--direct')) {
        const nuevas = await loadNuevas();
        nuevas[id] = { target, addedAt: nowIso(), lastFail: null };
        await writeJson(nuevasPath, nuevas);
        console.log(`Queda en "${NEW_PLATFORM}". Pasa sola a "${target}" cuando el chequeo la vea andar 3 días (promote).`);
    }
}

// Prueba una receta (archivo JSON) contra una URL, con navegador si tiene "render". No cambia nada.
async function tryRecipe(args) {
    const [file, url] = args;
    if (!file || !url) die('Usar try <receta.json> <url>');
    const recipe = await readJson(resolve(file));
    const cheerio = await import('cheerio');
    let page;
    try { page = await loadAgenda(recipe, url); } catch (error) { die(`no se pudo leer ${url}: ${error.message}`); }
    console.log(`${page.rendered ? 'navegador' : 'HTTP ' + page.status} · ${page.finalUrl} · ${page.body.length} caracteres${page.rendered ? ` · ${page.ms} ms` : ''}`);
    const events = parseWithRecipe(recipe, page.body, page.finalUrl, cheerio);
    if (!events) die('la receta NO reconoce esta página (revisar recognize/items/format)');
    console.log(`${events.length} eventos, ${events.filter(e => e.urls.length).length} con señal · hosts: ${hostsOf(events).join(', ')}`);
    for (const e of events.slice(0, 8)) console.log(`  ${e.time || '--:--'}  ${e.title}  [${e.urls.length} señales] ${e.urls[0] || ''}`);
    if (args.includes('--save')) await writeFile(args[args.indexOf('--save') + 1], page.body);
}

// ¿Las señales de una fuente abren un reproductor? Abre hasta N embeds en el navegador y mira si pide video.
async function probe(args) {
    const option = optionOf(args);
    const id = args[0];
    if (!id) die('Usar probe <id> [--max 3] [--json archivo]');
    const max = Number(option('--max') || 3);
    let source;
    for (const channel of await loadAll()) source = channel.sources.find(s => s.data.id === id)?.data || source;
    if (!source) die(`no existe la fuente ${id}`);
    const cheerio = await import('cheerio');
    const { probePlayer } = await import('./browser.mjs');
    const report = { id, checkedAt: nowIso(), tried: [], played: 0 };
    for (const mirror of source.mirrors) {
        let page;
        try { page = await loadAgenda(source.agendaRecipe, agendaUrl(source, mirror)); } catch { continue; }
        const events = parseWithRecipe(source.agendaRecipe, page.body, page.finalUrl, cheerio) || [];
        const needsResolve = source.agendaRecipe?.servers?.needsResolve;
        const referer = source.agendaRecipe?.servers?.fields?.referer?.literal || page.finalUrl;
        const urls = [...new Set(events.flatMap(e => e.urls))];
        // Una señal por host de video, para no probar 3 veces el mismo servidor.
        const byHost = new Map();
        for (const url of urls) { const host = new URL(url).hostname; if (!byHost.has(host)) byHost.set(host, url); }
        for (const url of [...byHost.values()].slice(0, max)) {
            const result = await probePlayer(url, referer);
            report.tried.push({ url, needsResolve: !!needsResolve, ...result });
            if (result.ok) report.played++;
            console.log(`${result.ok ? '▶️  reproduce' : '✖  no se vio video'} · ${url}${result.media?.length ? ` · ${result.media[0].slice(0, 100)}` : ''}`);
        }
        break;
    }
    if (!report.tried.length) console.log('No hay señales para probar (agenda vacía o sin conexión).');
    console.log(`${report.played}/${report.tried.length} señales reproducen`);
    if (option('--json')) await writeJson(option('--json'), report);
}

// Pasa a su solapa definitiva las fuentes de "Nuevas" que anduvieron N días seguidos (lo corre health.yml).
async function promote(args) {
    const option = optionOf(args);
    const health = await readJson(option('--health') || 'health.json');
    const days = Number(option('--days') || 3);
    const nuevas = await loadNuevas();
    const byId = new Map(health.results.map(r => [r.id, r]));
    const promoted = [], failing = [];
    for (const [id, entry] of Object.entries(nuevas)) {
        const result = byId.get(id);
        if (!result) continue;
        if (result.status === 'broken') { entry.lastFail = nowIso(); failing.push(id); continue; }
        const since = Math.max(Date.parse(entry.addedAt), entry.lastFail ? Date.parse(entry.lastFail) : 0);
        if (Date.now() - since < days * 86400000) continue;
        await forSource(id, source => { source.platform = entry.target; });
        delete nuevas[id];
        promoted.push(`${id} → ${entry.target}`);
    }
    await writeJson(nuevasPath, nuevas);
    await writeJson(join(root, '.promote-result.json'), { promoted, failing });
    console.log(promoted.length ? `Promovidas: ${promoted.join(', ')}` : 'Nada para promover.');
    if (failing.length) console.log(`En "${NEW_PLATFORM}" y rotas: ${failing.join(', ')}`);
}

// ---------- publicar (firma) ----------

async function liveSources(payload) {
    return Promise.all(payload.sourceFiles.map(f => readJson(join(root, f.path))));
}

async function nextRevision(taken) {
    const now = new Date(Date.now() - 3 * 3600 * 1000); // fecha de Argentina
    const day = Number(now.toISOString().slice(0, 10).replaceAll('-', '')) * 100;
    const existing = (await readdir(join(root, 'bundles'))).map(Number).filter(Number.isSafeInteger);
    for (const channel of CHANNELS) { const live = await liveManifest(channel); if (live) existing.push(live.revision); }
    return Math.max(day + 1, ...existing.map(n => n + 1), ...taken.map(n => n + 1));
}

async function publish(args) {
    const key = args[args.indexOf('--key') + 1];
    if (!args.includes('--key') || !key) die('Usar publish --key clave.pem');
    const published = [];
    for (const channel of await loadAll()) {
        const live = await liveManifest(channel);
        if (live && channel.catalog.revision !== live.revision) {
            die(`${channel.name}: catalog/${channel.name} parte de la revisión ${channel.catalog.revision} pero lo publicado es ${live.revision}. ` +
                'Alguien publicó a mano: correr `node tools/catalog.mjs sync`, rehacer el cambio y volver a subir.');
        }
        const local = stable({ settings: withoutBookkeeping(channel.catalog), sources: channel.sources.map(s => s.data) });
        const remote = live ? stable({ settings: withoutBookkeeping(live), sources: await liveSources(live) }) : null;
        if (JSON.stringify(local) === JSON.stringify(remote)) { console.log(`${channel.name}: sin cambios`); continue; }

        if (!existsSync(resolve(key)) || !(await readFile(resolve(key), 'utf8')).includes('PRIVATE KEY')) {
            die('Hay cambios para firmar pero falta la clave: configurar el secreto CONFIG_SIGNING_KEY (Settings > Secrets and variables > Actions).');
        }
        const revision = await nextRevision(published.map(p => p.revision));
        const tmp = join(root, '.tmp', channel.name);
        await rm(tmp, { recursive: true, force: true });
        execFileSync(process.execPath, [join(root, 'tools/config-tool.mjs'), 'bundle', '--catalog', join(channel.dir, 'catalog.json'),
            '--out', tmp, '--key', resolve(key), '--revision', String(revision), '--pubkey', join(root, 'config-public-key.txt')], { stdio: 'inherit' });
        await cp(join(tmp, 'bundles', String(revision)), join(root, 'bundles', String(revision)), { recursive: true, errorOnExist: true, force: false });
        await rename(join(tmp, channel.manifest), join(root, channel.manifest));
        channel.catalog.revision = revision;
        await writeJson(join(channel.dir, 'catalog.json'), channel.catalog);
        published.push({ channel: channel.name, manifest: channel.manifest, revision });
        console.log(`${channel.name}: publicado ${channel.manifest} revisión ${revision}`);
    }
    await rm(join(root, '.tmp'), { recursive: true, force: true });
    await writeJson(join(root, '.publish-result.json'), published);
    console.log(published.length ? `Publicados: ${published.map(p => `${p.channel}=${p.revision}`).join(', ')}` : 'Nada para publicar.');
}

// ---------- main ----------

const [command, ...args] = process.argv.slice(2);
switch (command) {
    case 'sync': await sync(); break;
    case 'show': for (const channel of await loadAll()) {
        const s = channel.sources.find(x => x.data.id === args[0]);
        if (s) console.log(`--- ${channel.name}${(channel.catalog.disabledSourceIds || []).includes(args[0]) ? ' (DESACTIVADA)' : ''}\n${JSON.stringify(s.data, null, 2)}`);
    } break;
    case 'mirrors': {
        const [id, ...urls] = args;
        if (!id || !urls.length) die('Usar mirrors <id> <url> [url...]');
        const first = urls.map(normalizeMirror);
        await forSource(id, source => { source.mirrors = [...new Set([...first, ...source.mirrors])].slice(0, 10); });
        break;
    }
    case 'set': {
        const [id, field, raw] = args;
        if (!id || !field || raw === undefined) die('Usar set <id> <campo> <valor JSON>');
        if (['id', 'mirrors'].includes(field)) die(`para ${field} usar el comando correspondiente`);
        let value;
        try { value = JSON.parse(raw); } catch { die('el valor tiene que ser JSON (strings entre comillas dobles)'); }
        // --only v4: cambios que las apps viejas no entienden (render, sourceTimeZone "device").
        const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
        await forSource(id, source => { if (value === null) delete source[field]; else source[field] = value; }, only);
        break;
    }
    case 'check': await check(args); break;
    case 'discover': await discover(args); break;
    case 'add': await addSource(args); break;
    case 'try': await tryRecipe(args); break;
    case 'probe': await probe(args); break;
    case 'promote': await promote(args); break;
    case 'publish': await publish(args); break;
    default:
        console.log(readFileSyncHeader());
}
if (['check', 'discover', 'try', 'probe'].includes(command)) await (await import('./browser.mjs')).closeBrowser();

function readFileSyncHeader() {
    return 'Comandos: show, mirrors, set, check, discover, try, add, probe, promote, sync, publish (ver encabezado de tools/catalog.mjs).';
}
