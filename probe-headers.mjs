// Sondeo de cabeceras para m3u8 protegidos por hotlink (Teletica 7 vía Bradmax).
// Prueba una matriz de combinaciones UA/Referer/Origin contra cada URL candidata
// y reporta status, content-type, server y forma del manifiesto.
// Uso: node probe-headers.mjs [url...]
import fs from 'node:fs';

const UA_VLC = 'VLC/3.0.16 LibVLC/3.0.16';
const UA_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const EMBED =
  'https://bradmax.com/client/embed-player/b59f1251a85ff4698cc563884f1c44d3811476c2_14426';

const CANDIDATAS = [
  {
    etiqueta: 'A cdn01 CR (mediaUrl)',
    url: 'https://cdn01.teletica.com/TeleticaLiveStreamCR/Stream/playlist_dvr.m3u8'
  },
  {
    etiqueta: 'B cdn01 sin CR (actual)',
    url: 'https://cdn01.teletica.com/TeleticaLiveStream/Stream/playlist_dvr.m3u8'
  },
  {
    etiqueta: 'C 5centscdn mediaUrl2',
    url: 'https://6zklxk9bdw9b-hls-live.5centscdn.com/TeleticaLiveStreamCR/d072c3a8dde8622c607ecd258fd628e8.sdp/playlist.m3u8'
  },
  {
    etiqueta: 'D 5centscdn chunks',
    url: 'https://6zklxk9bdw9b-hls-live.5centscdn.com/TeleticaLiveStreamCR/d072c3a8dde8622c607ecd258fd628e8.sdp/chunks.m3u8'
  }
];

const COMBOS = [
  { nombre: 'sin cabeceras', headers: {} },
  { nombre: 'UA VLC', headers: { 'User-Agent': UA_VLC } },
  { nombre: 'UA Chrome', headers: { 'User-Agent': UA_CHROME } },
  { nombre: 'Referer teletica', headers: { Referer: 'https://www.teletica.com/' } },
  { nombre: 'Referer bradmax', headers: { Referer: 'https://bradmax.com/' } },
  { nombre: 'Referer embed', headers: { Referer: EMBED } },
  { nombre: 'Origin bradmax', headers: { Origin: 'https://bradmax.com' } },
  { nombre: 'Ref+Origin bradmax', headers: { Referer: 'https://bradmax.com/', Origin: 'https://bradmax.com' } },
  { nombre: 'UA Chrome + Referer bradmax', headers: { 'User-Agent': UA_CHROME, Referer: 'https://bradmax.com/' } },
  { nombre: 'UA Chrome + Referer teletica', headers: { 'User-Agent': UA_CHROME, Referer: 'https://www.teletica.com/' } },
  { nombre: 'UA Chrome + Referer embed', headers: { 'User-Agent': UA_CHROME, Referer: EMBED } },
  { nombre: 'UA Chrome + Origin bradmax', headers: { 'User-Agent': UA_CHROME, Origin: 'https://bradmax.com' } }
];

// Clasifica el cuerpo: master, media playlist o error.
function analizar(body) {
  const lineas = body.split('\n').map((l) => l.trim());
  if (!lineas[0]?.startsWith('#EXTM3U')) {
    return { tipo: 'no-m3u8', muestra: lineas.filter(Boolean).slice(0, 3) };
  }
  const master = lineas.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  const variantes = [];
  for (let i = 0; i < lineas.length; i++) {
    if (lineas[i].startsWith('#EXT-X-STREAM-INF') && lineas[i + 1] && !lineas[i + 1].startsWith('#')) {
      const res = (lineas[i].match(/RESOLUTION=(\d+x\d+)/) || [])[1] || '?';
      variantes.push(`${res} -> ${lineas[i + 1]}`);
    }
  }
  const uris = lineas.filter((l) => l && !l.startsWith('#'));
  return {
    tipo: master ? 'master' : 'media',
    variantes,
    urisRelativas: uris.filter((u) => !u.startsWith('http')).length,
    urisAbsolutas: uris.filter((u) => u.startsWith('http')).length,
    cifrado: lineas.some((l) => l.startsWith('#EXT-X-KEY') && !l.includes('METHOD=NONE')),
    initMap: lineas.some((l) => l.startsWith('#EXT-X-MAP')),
    steering: lineas.some((l) => l.startsWith('#EXT-X-CONTENT-STEERING')),
    primerasUris: uris.slice(0, 2)
  };
}

async function probar(etiqueta, url, combo) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      headers: combo.headers,
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);
    const ct = res.headers.get('content-type') || '';
    const server = res.headers.get('server') || '';
    const cuerpo = res.ok ? await res.text() : '';
    return {
      etiqueta,
      combo: combo.nombre,
      status: res.status,
      ct,
      server,
      final: res.url !== url ? res.url : undefined,
      analisis: res.ok ? analizar(cuerpo) : undefined
    };
  } catch (error) {
    clearTimeout(timer);
    return { etiqueta, combo: combo.nombre, status: 0, error: error?.name || String(error) };
  }
}

const objetivo = process.argv.slice(2);
const lista = objetivo.length
  ? objetivo.map((u) => ({ etiqueta: u, url: u }))
  : CANDIDATAS;

const resultados = [];
for (const candidata of lista) {
  for (const combo of COMBOS) {
    const r = await probar(candidata.etiqueta, candidata.url, combo);
    resultados.push(r);
    const icono = r.status === 200 ? 'OK  ' : 'FAIL';
    console.log(
      `${icono} ${String(r.status).padStart(3)}  ${candidata.etiqueta.padEnd(24)}  ${combo.nombre}`
    );
  }
}

const ganadores = resultados.filter(
  (r) => r.status === 200 && r.analisis && r.analisis.tipo !== 'no-m3u8'
);

console.log('\n=== COMBINACIONES QUE FUNCIONAN ===');
if (!ganadores.length) {
  console.log('Ninguna. Posible geo-block, bloqueo por IP de datacenter o fingerprint TLS.');
} else {
  for (const g of ganadores) {
    const a = g.analisis;
    console.log(
      `\n[${g.etiqueta}] con "${g.combo}"\n` +
        `  tipo: ${a.tipo} | cifrado: ${a.cifrado} | EXT-X-MAP: ${a.initMap} | steering: ${a.steering}\n` +
        `  URIs: ${a.urisAbsolutas} absolutas / ${a.urisRelativas} relativas\n` +
        (a.variantes.length ? `  variantes:\n${a.variantes.map((v) => `    ${v}`).join('\n')}\n` : '') +
        (a.primerasUris.length ? `  muestra:\n${a.primerasUris.map((u) => `    ${u}`).join('\n')}` : '')
    );
  }
}

const detalle = resultados.filter((r) => r.status !== 200);
fs.writeFileSync('/tmp/probe-headers.json', JSON.stringify(resultados, null, 2));
console.log(`\nDetalle completo (${detalle.length} fallos) -> /tmp/probe-headers.json`);
