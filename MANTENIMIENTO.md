# Mantenimiento de fuentes — instrucciones para el agente de IA

Este repo es la configuración remota de **PelotaLibre TV** (app Android de uso personal). La app
baja un catálogo **firmado** de acá. Las fuentes son sitios hostiles: cambian de dominio, las bloquean
por orden judicial, se rediseñan y tienen certificados rotos.

## Cómo funciona la publicación (LEER)

- Lo que se edita es **`catalog/v1` … `catalog/v4`**: un catálogo por versión del motor de la app
  (`manifest.json`, `manifest-v2.json`, `manifest-v3.json`, `manifest-v4.json`). Cada fuente es
  `catalog/vN/sources/<id>.json`, con sus recetas adentro.
- **`catalog/v4` (app 0.14+) tiene el modo navegador** (`render`, ver abajo). Las fuentes que lo usan
  existen SOLO en v4; las herramientas ya lo manejan solas (`add`, `set --only v4`).
- **NO edites** `config.json` (formato viejo, la app actual lo ignora), `manifest*.json`, `bundles/`
  ni `version.json`. Los manifiestos los genera y firma GitHub Actions (`publish.yml`) cuando hacés
  push con cambios en `catalog/`. Vos no tenés la clave ni la necesitás.
- Usá la herramienta para editar: cambia la fuente **en todos los canales donde existe**.

```bash
npm ci                                                   # una vez (instala cheerio/undici)
node tools/catalog.mjs check                             # estado de todas las fuentes activas
node tools/catalog.mjs check rustico                     # una sola
node tools/catalog.mjs show rustico                      # ver la definición completa
node tools/catalog.mjs mirrors rustico https://nuevo.tld # pone el dominio nuevo PRIMERO (deja los viejos atrás)
node tools/catalog.mjs set rustico agendaPath '"/agenda2.php"'
node tools/catalog.mjs set rustico sourceUtcOffsetMinutes 60
node tools/catalog.mjs set alangulo2 sourceTimeZone '"device"' --only v4   # cambios que solo entiende la app nueva
node tools/catalog.mjs try receta.json https://sitio/agenda               # probar una receta sin agregar nada
node tools/catalog.mjs probe <id>                                          # ¿las señales abren un reproductor?
for v in v1 v2 v3 v4; do node tools/config-tool.mjs validate --catalog catalog/$v/catalog.json; done
```

**Navegador:** `check`, `discover`, `try` y `probe` abren Chromium cuando hace falta (recetas con
`render`, agendas armadas con JavaScript, prueba de señales). Si dicen "no se pudo abrir Chromium":
`npx playwright-core install --with-deps chromium` (o `CHROME_PATH=/ruta/a/chrome`).

`check` baja la agenda de cada mirror (con DNS público y TLS laxo, como la app) y la reconoce con la
receta real de la fuente. Estados: `ok` (cuenta eventos), `empty` (formato OK pero 0 eventos: normal
de madrugada; si dura días sospechar rediseño), `ok-fallback` (anda un mirror que no es el primero:
reordenar), `broken` (ningún mirror anda), `unverifiable` (Cloudflare). Las fuentes en
`disabledSourceIds` de cada `catalog.json` no se chequean.

## Procedimiento

1. `npm ci && node tools/catalog.mjs check`. Si te disparó un issue `fuente-caida`, el issue dice cuáles.
2. Solo tocá fuentes `broken` u `ok-fallback`. **Una fuente que anda no se toca**, aunque encuentres
   otro dominio.
3. **Dominio nuevo.** Pistas, en orden: (a) a dónde redirige el dominio viejo (`check` muestra
   "redirige a ..."; si redirige a la home, probá `<nuevo>/<agendaPath>`); (b) WebSearch con el nombre
   del sitio + "agenda" / "en vivo" / "dominio oficial"; (c) variantes de TLD del mismo nombre
   (.st .sx .su .la .cx .me .top .online .world). Verificá que sea **la misma agenda** (mismo estilo y
   mismos partidos que la fuente rota, no la de OTRA fuente del catálogo) y que `check <id>` dé `ok`
   con eventos > 0 (o `empty` si es horario sin partidos y la estructura es la correcta).
   Aplicalo con `mirrors <id> <url>`.
4. **Huso horario.** Si cambiaste dominio Y la agenda es otra plantilla, o cambiaste `agendaPath`,
   re-verificá `sourceUtcOffsetMinutes` cruzando un partido con una fuente sana (comparar horas
   CRUDAS; si coinciden, mismo huso). Perú = -300, UTC+1 = 60, UTC = 0. `targetUtcOffsetMinutes`
   (-180, Argentina) no se toca. Si solo cambió el dominio y el HTML es idéntico, el huso no cambia.
5. **Rediseño** (el sitio anda pero la receta no matchea): reescribí la receta (ver "Cómo escribir una
   receta"). Si la agenda la arma el JavaScript del sitio, usá el **modo navegador** (`render`): ya no
   hace falta tocar la app. Probala con `try`; si `check <id>` da `ok` y `probe <id>` reproduce al menos
   una señal, va directo a `main`. Si no llegás a que ande, dejala en una rama `fix/<id>-receta` y avisá.
6. **Nunca** borres fuentes ni las desactives. Si no encontrás reemplazo, reportalo.
7. Validá los tres canales (comando de arriba). Si algo falla, revertí (`git checkout catalog/`).
8. Si hay cambios válidos de dominio/path/huso: `git add catalog && git commit -m "Mantenimiento auto: <resumen>" && git push`
   a `main`. La Action firma y publica sola (y avisa por Telegram). Si no hay cambios, no commitees.

## Cómo escribir una receta

Una receta (`agendaRecipe`) dice dónde está cada dato. Mirá las fuentes existentes de ejemplo
(`show <id>`). Campos:

- `format`: `html` (selectores CSS) o `json` (rutas `$.a[*].b`). `recognize`: algo que solo existe si
  la página es la agenda. `items`: cada partido. `allowEmpty: true` si puede no haber partidos.
- `fields.title` / `time` / `date` / `category`: `select` (+ `read`: `text`, `ownText`, `attr` con
  `attribute`, `data` para texto de `<script>`), `literal`, y `transforms`: `trim, query, base64,
  urlDecode, absolute, before, after, replace, default`. `timeFormat`: `HH:mm`, `HH:mm:ss`, `h:mma`, `h:mm a`.
- `servers.items` (cada señal) y `servers.fields.url` / `name` / `quality` / `referer`.
  `servers.needsResolve: true` si el link es una página que hay que abrir para sacar el reproductor.
- `request.path`: otra ruta (o URL absoluta) para la agenda.

**Modo navegador (`render`, solo `catalog/v4`)** — cuando el HTML crudo no trae los partidos (los pinta
el JavaScript, vienen cifrados, Cloudflare): la app abre la página en un navegador invisible, espera y
la lee. Dos formas:

```json
"render": { "ready": "document.querySelector('ul.menu > li')" }
```
con `format: "html"`: la receta HTML de siempre, aplicada al HTML **ya armado**. `ready` es una
expresión JS que da verdadero cuando la agenda está lista (si falta, espera a que cargue la página).
Ojo: si puede no haber partidos, `ready` tiene que dar verdadero igual (ej. que exista el contenedor).

```json
"render": { "ready": "window.EVENTOS_DATA", "script": "return {eventos: EVENTOS_DATA};" }
```
con `format: "json"`: `script` es el cuerpo de una función que corre en la página y devuelve un
**objeto** (con el array adentro: `recognize` = `$.eventos`, `items` = `$.eventos[*]`). Sirve para leer
los datos que el sitio ya tiene en memoria o descifró. Opcionales: `timeoutMs` (≤25000), `settleMs` (≤5000).

**Hora con navegador:** muchos sitios convierten la hora a la zona del aparato. `discover` lo detecta
(abre la página con dos zonas horarias) y sugiere `--offset device` (= `sourceTimeZone: "device"`):
la app toma la hora tal cual la muestra el TV y la pasa a Argentina. Si el sitio no convierte, usar el
huso que sugiera `discover` como siempre.

## Descubrir fuentes NUEVAS (cada corrida, además de arreglar las rotas)

En Google aparecen sitios "pelota libre" nuevos todas las semanas. La mayoría NO sirve: guías/blogs
SEO, clones con malware, dominios aparcados, o espejos de una agenda que ya tenemos. La herramienta
lo distingue sola:

1. Buscá con WebSearch (varias consultas, en paralelo): `pelotalibre`, `pelota libre tv en vivo`,
   `futbol libre en vivo agenda`, `rojadirecta en vivo`, `al angulo tv`, `rustico tv`,
   `futbol libre tv dominio nuevo`. También servís como fuente las notas tipo "qué webs abren hoy".
   Juntá los DOMINIOS (no notas de diarios, ni Play Store, ni redes sociales).
2. `node tools/catalog.mjs discover dominio1 dominio2 ...` (de a 10). Prueba el HTML crudo y, si no
   encuentra agenda, la abre en el navegador. Veredictos:
   - `ya-conocido:<id>` / `no-responde` / `incautado` / `sin-agenda-reconocible` (guía o clon) → nada.
   - `espejo-de:<id>` → misma agenda que una fuente existente: sumalo como mirror de ESA fuente con
     `mirrors <id> <url>` **solo si esa fuente está rota o con fallback**; si anda, no hace falta.
   - `agenda-nueva:receta-<plantilla>` (o `...+render` si hizo falta el navegador) → agenda distinta
     que una receta existente ya lee. `discover` imprime el comando `add` exacto (con `--render` y
     `--offset` si corresponde). Ponele `--platform` con la marca del sitio.
   - `sin-agenda-reconocible` con la pista "la home tiene señales/iframes" → plantilla nueva. Buscá dónde
     está la agenda (HTML armado, `fetch(`, `.json`, variables JS: `try` con `--save` te deja ver lo que
     devuelve), escribí la receta en un archivo y probala con `try receta.json <url>` hasta que lea bien
     títulos, horas y señales. Agregala con `add <id> --recipe receta.json --mirror ... --platform ...`.
3. **Antes de dejarla**, las dos pruebas tienen que dar bien: `check <id>` → `ok` con eventos, y
   `probe <id>` → al menos 1 señal que reproduce. Si no, sacala (`git checkout catalog nuevas.json`) y
   reportala. Con eso va directo a `main`, **sin revisión humana**: `add` la pone en la solapa
   **"Nuevas"** de la app y el chequeo automático la pasa sola a su solapa definitiva cuando anduvo 3
   días seguidos (`promote`, en `health.yml`). Si se rompe estando en "Nuevas", se queda ahí.
4. Máximo 3 fuentes nuevas por corrida. `--platform` = la marca que usa el sitio ("Pelota Libre",
   "Fútbol Libre", "Al Ángulo TV", "Rústico TV"); el nombre lo arma `add` con la marca + el dominio.
   Huso: el que sugiere `discover` con mayoría clara (≥70% de los votos) o `device`; si no hay mayoría,
   no la agregues.

## Particularidades conocidas

- `alangulo1` y `alangulo2` son fuentes DISTINTAS del mismo operador (agenda y huso propios). No
  apuntes una a la agenda de la otra.
- Pelota Libre tiene varias variantes (`pelotalibre`, `pelotaalibrela`, `pelotalibremx`, `futbolvivo`,
  `futbolvivotv`) bajo la misma solapa; cada una tiene su propia agenda.
- `futbolvivotv` usa una agenda cifrada (`documentDecoder`): `check` solo verifica que responda. Si
  algún día cambian la clave, la alternativa es el modo navegador sobre `https://futbolvivo.tv/`
  (filas `li.se-row`, la hora ya viene en la zona del aparato → `device`).
- `alangulo2` arma la agenda con JavaScript (`eventos.js`): en `catalog/v4` se lee con navegador
  (`render`) y hora `device`; en v1–v3 queda vacía (las apps viejas no tienen navegador).
- Desde Argentina muchos de estos dominios están bloqueados por DNS del ISP; eso NO significa que
  estén caídos. `check` usa DNS público justamente por eso.

## Aviso por Telegram

Al terminar SIEMPRE, mandá un resumen (texto plano, ≤3500 caracteres) que empiece con
"PelotaLibre TV - Mantenimiento": estado de cada fuente, qué cambiaste exactamente y por qué, y qué
queda pendiente (ramas para revisar, fuentes nuevas agregadas a "Nuevas", lo que no se pudo arreglar).

```bash
curl -s -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
  --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$RESUMEN"
```

Verificá que responda `{"ok":true}`; si falla, reintentá una vez.
