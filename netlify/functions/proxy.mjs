import canales from './_canales.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type'
};

const json = (status, obj) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' }
  });

const text = (status, contentType, body) =>
  new Response(body, {
    status,
    headers: { ...CORS, 'Content-Type': contentType, 'Cache-Control': 'no-store' }
  });

// Deja en el master solo la variante de mayor calidad que quepa en maxHeight.
// Sirve para acotar el ancho de banda cuando todo el canal pasa por el proxy.
function acotarVariantes(texto, maxHeight) {
  const lineas = texto.split('\n').map((l) => l.trim()).filter(Boolean);
  const variantes = [];
  const resto = [];

  for (let i = 0; i < lineas.length; i++) {
    if (lineas[i].startsWith('#EXT-X-STREAM-INF')) {
      const uri = lineas[i + 1];
      if (uri && !uri.startsWith('#')) {
        variantes.push({
          info: lineas[i],
          uri,
          alto: parseInt((lineas[i].match(/RESOLUTION=\d+x(\d+)/) || [])[1] || '0', 10)
        });
        i += 1;
        continue;
      }
    }
    resto.push(lineas[i]);
  }

  if (!variantes.length) return texto;

  const permitidas = variantes.filter((v) => v.alto === 0 || v.alto <= maxHeight);
  const elegida = (permitidas.length ? permitidas : variantes)
    .sort((a, b) => b.alto - a.alto)[0];

  return [...resto, elegida.info, elegida.uri].join('\n');
}

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: CORS });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return json(405, { error: 'Método no permitido. Usa GET.' });
  }

  const url = new URL(req.url);
  const id = url.searchParams.get('id');
  const relPath = url.searchParams.get('path');
  const raw = id ? canales[id] : undefined;
  const entry = typeof raw === 'object' && raw !== null ? raw : raw ? { url: raw } : null;
  const channelUrl = entry?.url;

  if (!channelUrl) {
    return json(404, { error: 'Identificador de canal no encontrado' });
  }

  const raiz = new URL(channelUrl);
  const carpeta = new URL('.', channelUrl);

  // Modo proxy total: el CDN exige las cabeceras también en variantes y segmentos,
  // y los players de Android/Roku no permiten enviar Referer, así que todo el
  // canal (manifiestos + segmentos) pasa por aquí.
  const proxyTotal = Boolean(entry.referrer) && !entry.direct;

  let targetUrl = channelUrl;
  if (relPath) {
    let resuelta;
    try {
      resuelta = new URL(relPath, carpeta);
    } catch {
      return json(400, { error: 'path inválido' });
    }
    // Solo recursos del mismo origen y dentro de la carpeta del canal:
    // evita que el proxy se use como proxy abierto.
    if (resuelta.origin !== raiz.origin || !resuelta.pathname.startsWith(carpeta.pathname)) {
      return json(403, { error: 'path fuera del ámbito del canal' });
    }
    targetUrl = resuelta.toString();
  }

  // Cabeceras hacia el origen: UA de reproductor + Referer del embed si aplica
  const cabecerasOrigen = { 'User-Agent': 'VLC/3.0.16 LibVLC/3.0.16', Accept: '*/*' };
  if (entry.referrer) cabecerasOrigen.Referer = entry.referrer;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9_000);

  try {
    const upstream = await fetch(targetUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: cabecerasOrigen,
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!upstream.ok) {
      return json(upstream.status, { error: `Error en el servidor de origen (HTTP ${upstream.status})` });
    }

    const contentType = upstream.headers.get('content-type') || '';
    const esManifiesto =
      contentType.includes('mpegurl') || targetUrl.split('?')[0].endsWith('.m3u8');

    if (!esManifiesto) {
      const cabeceras = {
        ...CORS,
        'Content-Type': contentType || 'application/octet-stream',
        'Cache-Control': 'no-store'
      };
      if (req.method === 'HEAD') return new Response(null, { status: 200, headers: cabeceras });

      const buffer = await upstream.arrayBuffer();
      cabeceras['Content-Length'] = String(buffer.byteLength);
      return new Response(buffer, { status: 200, headers: cabeceras });
    }

    let data = await upstream.text();

    // Acota la calidad si el canal limita el bitrate (menos ancho de banda del proxy)
    if (proxyTotal && entry.maxHeight) {
      data = acotarVariantes(data, entry.maxHeight);
    }

    const propio = `${url.origin}/api/proxy`;

    // Convierte una URI del manifiesto en un path relativo a la carpeta del canal
    const aPath = (uri) => {
      let absoluta;
      try {
        absoluta = new URL(uri, targetUrl);
      } catch {
        return null;
      }
      if (absoluta.origin !== raiz.origin) return null;
      if (!absoluta.pathname.startsWith(carpeta.pathname)) return null;
      return absoluta.pathname.slice(carpeta.pathname.length) + absoluta.search;
    };

    const porProxy = (rel) =>
      `${propio}?id=${encodeURIComponent(id)}&path=${encodeURIComponent(rel)}`;

    // Se elimina content steering: los players antiguos no lo soportan y puede
    // abortar la carga del manifiesto.
    const modifiedPlaylist = data
      .split('\n')
      .map((line) => {
        const trimmedLine = line.trim();
        if (!trimmedLine) return '';
        if (trimmedLine.startsWith('#EXT-X-CONTENT-STEERING')) return '';

        if (trimmedLine.startsWith('#')) {
          if (!proxyTotal) return trimmedLine;
          // URI="..." de #EXT-X-KEY / #EXT-X-MAP también necesitan pasar por el proxy
          return trimmedLine.replace(/URI="([^"]+)"/g, (todo, uri) => {
            const rel = aPath(uri);
            return rel ? `URI="${porProxy(rel)}"` : todo;
          });
        }

        if (proxyTotal) {
          const rel = aPath(trimmedLine);
          return rel ? porProxy(rel) : trimmedLine;
        }

        // Modo híbrido: URIs absolutas del origen (el vídeo no pasa por el proxy)
        try {
          return new URL(trimmedLine, targetUrl).toString();
        } catch {
          return trimmedLine;
        }
      })
      .filter((line) => line !== '')
      .join('\n');

    if (req.method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: { ...CORS, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }
      });
    }

    return text(200, 'application/vnd.apple.mpegurl', modifiedPlaylist);
  } catch (error) {
    if (error?.name === 'AbortError') {
      return json(504, { error: 'Timeout: el servidor de origen no respondió a tiempo' });
    }
    return json(502, { error: 'Fallo interno procesando el stream' });
  }
};
