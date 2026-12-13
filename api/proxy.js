import canales from '../canales.json' with { type: 'json' };

const UA = 'VLC/3.0.16 LibVLC/3.0.16';

// Normaliza una entrada de canales.json a objeto ({ url, direct?, referrer?, maxHeight? })
function entradaDe(id) {
  const valor = canales[id];
  if (!valor) return null;
  return typeof valor === 'object' ? valor : { url: valor };
}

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

export default async function handler(req, res) {
  // Inyectar cabeceras CORS para webOS/Roku (evita que el reproductor aborte la reproducción)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Método no permitido. Usa GET.' });
  }

  // Capturar el ID del canal desde la URL (ej: /api/proxy?id=canal_prueba)
  const { id, path } = req.query;
  const entrada = typeof id === 'string' ? entradaDe(id) : null;

  if (!entrada?.url) {
    return res.status(404).json({ error: 'Identificador de canal no encontrado en canales.json' });
  }

  const raiz = new URL(entrada.url);
  const carpeta = new URL('.', entrada.url);

  // Modo proxy total: el CDN exige las cabeceras también en variantes y segmentos,
  // y los players de Android/Roku no permiten enviar Referer, así que todo el
  // canal (manifiestos + segmentos) pasa por aquí.
  const proxyTotal = Boolean(entrada.referrer) && !entrada.direct;

  let targetUrl = entrada.url;
  if (typeof path === 'string' && path) {
    let resuelta;
    try {
      resuelta = new URL(path, carpeta);
    } catch {
      return res.status(400).json({ error: 'path inválido' });
    }
    // Solo recursos del mismo origen y dentro de la carpeta del canal:
    // evita que el proxy se use como proxy abierto.
    if (resuelta.origin !== raiz.origin || !resuelta.pathname.startsWith(carpeta.pathname)) {
      return res.status(403).json({ error: 'path fuera del ámbito del canal' });
    }
    targetUrl = resuelta.toString();
  }

  // Cabeceras hacia el origen: UA de reproductor + Referer del embed si aplica
  const cabecerasOrigen = { 'User-Agent': UA, Accept: '*/*' };
  if (entrada.referrer) cabecerasOrigen.Referer = entrada.referrer;

  try {
    // Evita que la función quede colgada si el origen no responde
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9_000);

    const upstream = await fetch(targetUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: cabecerasOrigen,
      signal: controller.signal
    });

    clearTimeout(timeout);

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        error: `Error en el servidor de origen (HTTP ${upstream.status})`
      });
    }

    const contentType = upstream.headers.get('content-type') || '';
    const esManifiesto =
      contentType.includes('mpegurl') || targetUrl.split('?')[0].endsWith('.m3u8');

    // Modo binario: segmentos/otros recursos pasan tal cual (sin reescritura).
    // No se copia content-encoding porque fetch ya descomprime la respuesta.
    if (!esManifiesto) {
      res.setHeader('Content-Type', contentType || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') return res.status(200).end();

      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Length', String(buffer.byteLength));
      return res.status(200).send(buffer);
    }

    let data = await upstream.text();

    // Acota la calidad si el canal limita el bitrate (menos ancho de banda del proxy)
    if (proxyTotal && entrada.maxHeight) {
      data = acotarVariantes(data, entrada.maxHeight);
    }

    const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const propio = `${proto}://${host}/api/proxy`;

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

    // Reescritura del manifiesto. Compatibilidad con players antiguos
    // (Netcast/webOS 4.x): se elimina la etiqueta de content steering (no la
    // soportan y puede abortar la carga del manifiesto).
    const modifiedPlaylist = data
      .split('\n')
      .map((line) => {
        const trimmedLine = line.trim();
        if (!trimmedLine) return '';

        if (trimmedLine.startsWith('#EXT-X-CONTENT-STEERING')) {
          return '';
        }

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
        if (trimmedLine.startsWith('http')) return trimmedLine;
        return new URL('.', targetUrl).href + trimmedLine;
      })
      .filter((line) => line !== '')
      .join('\n');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') return res.status(200).end();
    return res.status(200).send(modifiedPlaylist);
  } catch (error) {
    if (error?.name === 'AbortError') {
      return res.status(504).json({ error: 'Timeout: el servidor de origen no respondió a tiempo' });
    }
    res.status(502).json({ error: 'Fallo interno procesando el stream' });
  }
}