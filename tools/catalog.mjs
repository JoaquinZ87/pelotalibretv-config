#!/usr/bin/env node
// Herramienta de mantenimiento del catálogo firmado de PelotaLibre TV.
//
// El catálogo EDITABLE vive en catalog/v1, catalog/v2 y catalog/v3 (uno por motor de la app:
// manifest.json, manifest-v2.json y manifest-v3.json). Cada fuente está "materializada"
// (las recetas van adentro del archivo de la fuente). Se edita eso y GitHub Actions firma y publica.
//
//   node tools/catalog.mjs show <id>                 muestra la fuente en cada canal
//   node tools/catalog.mjs mirrors <id> <url>...     pone esas URLs PRIMERO en mirrors (todos los canales)
//   node tools/catalog.mjs set <id> <campo> <json>   cambia un campo (todos los canales), ej: set rustico agendaPath '"/agenda2.php"'
//   node tools/catalog.mjs check [id...] [--json archivo] [--md archivo]
//                                                    chequeo de salud (baja cada agenda y la reconoce con su receta)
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
];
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

async function forSource(id, change) {
    let touched = 0;
    for (const channel of await loadAll()) {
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

async function checkMirror(source, mirror, cheerio) {
    // Igual que RecipeEngine: request.path (si existe) pisa agendaPath y, si es absoluta, también el mirror.
    const path = (typeof source.agendaRecipe === 'object' && source.agendaRecipe?.request?.path) || source.agendaPath || '/';
    const url = new URL(path, mirror.replace(/\/$/, '') + '/').toString();
    let page;
    try { page = await fetchPage(url); } catch (error) {
        return { mirror, url, state: 'down', detail: String(error.cause?.code || error.cause?.message || error.message) };
    }
    const base = { mirror, url, finalUrl: page.finalUrl, http: page.status, bytes: page.body.length };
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

// ---------- publicar (firma) ----------

async function liveSources(payload) {
    return Promise.all(payload.sourceFiles.map(f => readJson(join(root, f.path))));
}

async function nextRevision(taken) {
    const now = new Date(Date.now() - 3 * 3600 * 1000); // fecha de Argentina
    const day = Number(now.toISOString().slice(0, 10).replaceAll('-', '')) * 100;
    const existing = (await readdir(join(root, 'bundles'))).map(Number).filter(Number.isSafeInteger);
    for (const channel of CHANNELS) existing.push((await liveManifest(channel)).revision);
    return Math.max(day + 1, ...existing.map(n => n + 1), ...taken.map(n => n + 1));
}

async function publish(args) {
    const key = args[args.indexOf('--key') + 1];
    if (!args.includes('--key') || !key) die('Usar publish --key clave.pem');
    const published = [];
    for (const channel of await loadAll()) {
        const live = await liveManifest(channel);
        if (channel.catalog.revision !== live.revision) {
            die(`${channel.name}: catalog/${channel.name} parte de la revisión ${channel.catalog.revision} pero lo publicado es ${live.revision}. ` +
                'Alguien publicó a mano: correr `node tools/catalog.mjs sync`, rehacer el cambio y volver a subir.');
        }
        const local = stable({ settings: withoutBookkeeping(channel.catalog), sources: channel.sources.map(s => s.data) });
        const remote = stable({ settings: withoutBookkeeping(live), sources: await liveSources(live) });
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
        await forSource(id, source => { source[field] = value; });
        break;
    }
    case 'check': await check(args); break;
    case 'publish': await publish(args); break;
    default:
        console.log(readFileSyncHeader());
}

function readFileSyncHeader() {
    return 'Comandos: show, mirrors, set, check, sync, publish (ver encabezado de tools/catalog.mjs).';
}
