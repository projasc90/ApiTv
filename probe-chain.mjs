// Validador de cadena HLS: master -> variante -> segmento.
// Prueba resolución de URIs relativas contra la raíz del origen y contra la
// carpeta del manifiesto, y si el segmento exige también el Referer.
// Uso: node probe-chain.mjs [master.m3u8] [referrer] ["referrer vacío" para omitirlo]
const MASTER = process.argv[2] || 'https://cdn01.teletica.com/TeleticaLiveStreamCR/Stream/playlist_dvr.m3u8';
const REFERER = process.argv[3] === undefined ? 'https://bradmax.com/' : process.argv[3];

async function get(url, extra = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const headers = REFERER ? { Referer: REFERER } : {};
  try {
    const res = await fetch(url, {
      headers: { ...headers, ...extra },
      signal: controller.signal
    });
    clearTimeout(timer);
    const ct = res.headers.get('content-type') || '';
    const esTexto = /mpegurl|text|json/i.test(ct);
    return {
      status: res.status,
      ct,
      body: esTexto && res.ok ? await res.text() : '',
      bytes: esTexto ? undefined : (await res.arrayBuffer()).byteLength
    };
  } catch (error) {
    clearTimeout(timer);
    return { status: 0, ct: '', body: '', error: error?.name };
  }
}

console.log('=== 1. MASTER ===');
const master = await get(MASTER);
console.log(`status ${master.status} | ${master.ct}\n${master.body}`);

const lineas = master.body.split('\n').map((l) => l.trim());
const variantes = [];
for (let i = 0; i < lineas.length; i++) {
  if (lineas[i].startsWith('#EXT-X-STREAM-INF') && lineas[i + 1] && !lineas[i + 1].startsWith('#')) {
    variantes.push({ info: lineas[i], uri: lineas[i + 1] });
  }
}

const origen = new URL(MASTER).origin;
const mejor = variantes[0];
if (!mejor) {
  console.log('No se encontraron variantes. Fin.');
  process.exit(0);
}

const candidatos = {
  'raíz del origen': new URL(mejor.uri, origen + '/').toString(),
  'carpeta del manifiesto': new URL(mejor.uri, MASTER).toString()
};

console.log('\n=== 2. VARIANTE (720p) ===');
for (const [nombre, url] of Object.entries(candidatos)) {
  const r = await get(url);
  console.log(`\n[${nombre}] ${url}\n  status ${r.status} | ${r.ct}`);
  if (r.status === 200) {
    console.log(`  body:\n${r.body.split('\n').slice(0, 12).map((l) => `    ${l}`).join('\n')}`);
  }
}

// 3. Segmento: usar la variante que funcione
let varianteOk = null;
for (const [nombre, url] of Object.entries(candidatos)) {
  const r = await get(url);
  if (r.status === 200) { varianteOk = { nombre, url, body: r.body }; break; }
}
if (!varianteOk) {
  console.log('\nNinguna variante responde 200. Fin.');
  process.exit(0);
}

const uris = varianteOk.body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const seg = uris[0];
if (!seg) { console.log('\nVariante sin segmentos. Fin.'); process.exit(0); }

const segUrl = new URL(seg, varianteOk.url).toString();
console.log(`\n=== 3. SEGMENTO ===\n${segUrl}`);
console.log('  con Referer:   ', JSON.stringify(await get(segUrl)).slice(0, 120));
console.log('  sin Referer:   ', JSON.stringify(await get(segUrl, { Referer: undefined })).slice(0, 120));
console.log('  sin cabeceras: ', JSON.stringify(await get(segUrl, { Referer: undefined, 'User-Agent': 'okhttp/4.9' })).slice(0, 120));
