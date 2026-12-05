# Mantenimiento de fuentes — instrucciones para el agente de IA

Este repo es la configuración remota de **PelotaLibre TV** (app Android de uso personal). La app
baja un catálogo **firmado** de acá. Las fuentes son sitios hostiles: cambian de dominio, las bloquean
por orden judicial, se rediseñan y tienen certificados rotos.

## Cómo funciona la publicación (LEER)

- Lo que se edita es **`catalog/v1`, `catalog/v2` y `catalog/v3`**: un catálogo por versión del motor de
  la app (`manifest.json`, `manifest-v2.json`, `manifest-v3.json`). Cada fuente es
  `catalog/vN/sources/<id>.json`, con sus recetas adentro.
- **NO edites** `config.json` (formato viejo, la app actual lo ignora), `manifest*.json`, `bundles/`
  ni `version.json`. Los manifiestos los genera y firma GitHub Actions (`publish.yml`) cuando hacés
  push con cambios en `catalog/`. Vos no tenés la clave ni la necesitás.
- Usá la herramienta para editar: cambia la fuente **en los tres canales a la vez**.

```bash
npm ci                                                   # una vez (instala cheerio/undici)
node tools/catalog.mjs check                             # estado de todas las fuentes activas
node tools/catalog.mjs check rustico                     # una sola
node tools/catalog.mjs show rustico                      # ver la definición completa
node tools/catalog.mjs mirrors rustico https://nuevo.tld # pone el dominio nuevo PRIMERO (deja los viejos atrás)
node tools/catalog.mjs set rustico agendaPath '"/agenda2.php"'
node tools/catalog.mjs set rustico sourceUtcOffsetMinutes 60
for v in v1 v2 v3; do node tools/config-tool.mjs validate --catalog catalog/$v/catalog.json; done
```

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
5. **Rediseño** (el sitio anda pero la receta no matchea): las recetas son declarativas (ver
   `agendaRecipe` dentro de la fuente; formato `html` con selectores CSS/Jsoup o `json` con rutas
   `$.a[*].b`; transforms `trim, query, base64, urlDecode, absolute, before, after, replace, default`).
   Si podés reescribir la receta para que matchee, hacelo **en una rama** (`fix/<id>-receta`), pusheala
   y avisá por Telegram con el link de comparación para que un humano la revise y mergee. No la
   mandes a `main`. Si los datos solo existen después de ejecutar JavaScript (ej. variable JS que
   arma la lista en el navegador), reportalo como **NECESITA CAMBIO DE CÓDIGO**.
6. **Nunca** borres fuentes ni las desactives. Si no encontrás reemplazo, reportalo.
7. Validá los tres canales (comando de arriba). Si algo falla, revertí (`git checkout catalog/`).
8. Si hay cambios válidos de dominio/path/huso: `git add catalog && git commit -m "Mantenimiento auto: <resumen>" && git push`
   a `main`. La Action firma y publica sola (y avisa por Telegram). Si no hay cambios, no commitees.

## Descubrir fuentes NUEVAS (cada corrida, además de arreglar las rotas)

En Google aparecen sitios "pelota libre" nuevos todas las semanas. La mayoría NO sirve: guías/blogs
SEO, clones con malware, dominios aparcados, o espejos de una agenda que ya tenemos. La herramienta
lo distingue sola:

1. Buscá con WebSearch (varias consultas, en paralelo): `pelotalibre`, `pelota libre tv en vivo`,
   `futbol libre en vivo agenda`, `rojadirecta en vivo`, `al angulo tv`, `rustico tv`,
   `futbol libre tv dominio nuevo`. También servís como fuente las notas tipo "qué webs abren hoy".
   Juntá los DOMINIOS (no notas de diarios, ni Play Store, ni redes sociales).
2. `node tools/catalog.mjs discover dominio1 dominio2 ...` (de a 10). Veredictos:
   - `ya-conocido:<id>` / `no-responde` / `incautado` / `sin-agenda-reconocible` (guía o clon) → nada.
   - `espejo-de:<id>` → misma agenda que una fuente existente: sumalo como mirror de ESA fuente con
     `mirrors <id> <url>` **solo si esa fuente está rota o con fallback**; si anda, no hace falta.
   - `agenda-nueva:receta-<plantilla>` → agenda distinta que una receta existente ya lee. Agregala:
     `node tools/catalog.mjs add <id-nuevo> --from <plantilla> --mirror https://dominio --agenda <url-de-la-agenda> --offset <huso-sugerido> --name "Pelota Libre (xx)"`
     Condiciones para mandarla directo a `main`: ≥5 eventos con señal, huso sugerido con mayoría
     clara (≥70% de los votos), y al menos 1 host de video ya conocido. Si no se cumplen → rama.
     Después `check <id-nuevo>` tiene que dar `ok`.
   - `sin-agenda-reconocible` con la pista "la home tiene señales/iframes" → plantilla nueva. Buscá el
     JSON/HTML de la agenda (mirá `fetch(`, `agenda`, `.json` en la home y sus `<script src>`), escribí
     una receta (ver otras fuentes de ejemplo) y probala con `check`. Una receta escrita por vos va
     SIEMPRE a una rama `nueva/<id>` (no a main), con el link en el Telegram.
3. Máximo 3 fuentes nuevas por corrida. `platform` = la marca que usa el sitio ("Pelota Libre",
   "Fútbol Libre", "Al Ángulo TV", "Rústico TV"); el `name` lleva la marca + algo corto del dominio.

## Particularidades conocidas

- `alangulo1` y `alangulo2` son fuentes DISTINTAS del mismo operador (agenda y huso propios). No
  apuntes una a la agenda de la otra.
- Pelota Libre tiene varias variantes (`pelotalibre`, `pelotaalibrela`, `pelotalibremx`, `futbolvivo`,
  `futbolvivotv`) bajo la misma solapa; cada una tiene su propia agenda.
- `futbolvivotv` usa una agenda cifrada (`documentDecoder`): `check` solo verifica que responda.
- Desde Argentina muchos de estos dominios están bloqueados por DNS del ISP; eso NO significa que
  estén caídos. `check` usa DNS público justamente por eso.

## Aviso por Telegram

Al terminar SIEMPRE, mandá un resumen (texto plano, ≤3500 caracteres) que empiece con
"PelotaLibre TV - Mantenimiento": estado de cada fuente, qué cambiaste exactamente y por qué, y qué
queda pendiente (ramas para revisar, "NECESITA CAMBIO DE CÓDIGO").

```bash
curl -s -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
  --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$RESUMEN"
```

Verificá que responda `{"ok":true}`; si falla, reintentá una vez.
