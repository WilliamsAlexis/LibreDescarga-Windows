/**
 * sniffer.js (extensión) — DETECTOR DE MEDIOS POR TRÁFICO DE RED
 * -----------------------------------------------------------------------------
 * ¿CÓMO FUNCIONA? (resumen para explicar en clase)
 *
 *   Cuando abres una página y pulsas "play", el navegador hace peticiones HTTP
 *   para pedir el archivo de vídeo al servidor. Estas peticiones son visibles
 *   para una extensión que tenga el permiso "webRequest". Así trabaja IDM:
 *
 *     1. El navegador pide un recurso            -> evento onBeforeRequest
 *     2. El servidor responde con cabeceras HTTP -> evento onHeadersReceived
 *        (aquí viene "Content-Type: video/mp4" y "Content-Length: 734003200")
 *     3. Miramos esas cabeceras. Si el tipo es vídeo/audio y el tamaño es
 *        razonable, lo APUNTAMOS en una lista asociada a la pestaña.
 *     4. El popup lee esa lista y deja enviar cada elemento a la app.
 *
 *   IMPORTANTE: solo leemos las CABECERAS. Nunca tocamos el contenido del vídeo.
 *
 * LÍMITES (para comentar en clase):
 *   - Solo detecta archivos directos (mp4, webm, mp3...). No descarga flujos
 *     por trozos (HLS/DASH), que necesitan otro procesamiento.
 *   - No salta protecciones: los vídeos con DRM (Netflix, Disney+...) viajan
 *     cifrados y no se pueden usar aunque se detecte su dirección.
 *   - Úsalo solo con contenido que tengas derecho a descargar (tuyo, licencia
 *     libre, dominio público o permitido por el sitio).
 * -----------------------------------------------------------------------------
 */

/** Tamaño mínimo (bytes) para considerar que algo es un vídeo real y no un anuncio o icono. */
const SNIFF_MIN_BYTES = 200 * 1024; // 200 KB

/** Máximo de elementos que recordamos por pestaña (evita crecer sin límite). */
const SNIFF_MAX_PER_TAB = 30;

/**
 * Lista de medios detectados, por pestaña.
 * Map<tabId, Map<url, {url, type, size, time}>>
 * Usamos Map dentro de Map: el segundo evita duplicados por URL.
 */
const sniffedByTab = new Map();

/**
 * Lee una cabecera HTTP concreta de la respuesta.
 * @param {chrome.webRequest.HttpHeader[]} headers - Lista de { name, value }.
 * @param {string} name - Nombre de la cabecera (sin importar mayúsculas).
 * @returns {string} Su valor, o "" si no existe.
 */
function sniffHeader(headers = [], name) {
  const found = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return found?.value || '';
}

/**
 * Calcula el tamaño total del archivo a partir de las cabeceras.
 * - Normal:       "Content-Length: 5000"            -> 5000
 * - Respuesta parcial (el reproductor pide trozos con "Range"):
 *                 "Content-Range: bytes 0-999/5000" -> 5000 (lo que va tras la barra)
 * @param {chrome.webRequest.HttpHeader[]} headers
 * @returns {number} Tamaño en bytes (0 si no se sabe).
 */
function sniffTotalSize(headers) {
  const range = sniffHeader(headers, 'content-range'); // p. ej. "bytes 0-999/5000"
  const match = /\/(\d+)$/.exec(range);
  if (match) return Number(match[1]);
  return Number(sniffHeader(headers, 'content-length')) || 0;
}

/**
 * Decide si una respuesta es un medio descargable y, si lo es, la apunta.
 * Se ejecuta por CADA respuesta que recibe el navegador, así que debe ser rápida.
 * @param {chrome.webRequest.WebResponseHeadersDetails} details
 * @returns {void}
 */
function sniffResponse(details) {
  // tabId -1 = peticiones que no son de ninguna pestaña (otras extensiones, etc.).
  if (details.tabId < 0) return;
  // Solo nos interesan respuestas correctas: 200 (completo) o 206 (parcial).
  if (details.statusCode !== 200 && details.statusCode !== 206) return;

  const contentType = sniffHeader(details.responseHeaders, 'content-type').toLowerCase();
  const isMediaType = contentType.startsWith('video/') || contentType.startsWith('audio/');
  // Algunos servidores mandan "application/octet-stream": en ese caso miramos la extensión.
  const path = new URL(details.url).pathname.toLowerCase();
  const isMediaExt = /\.(mp4|webm|mkv|mov|m4v|mp3|m4a|ogg|opus|flac|wav)$/.test(path);
  if (!isMediaType && !isMediaExt) return;

  // Descartamos los flujos por trozos: no son un archivo completo descargable.
  if (/mpegurl|dash\+xml/.test(contentType) || /\.(m3u8|mpd)$/.test(path)) return;

  const size = sniffTotalSize(details.responseHeaders);
  if (size && size < SNIFF_MIN_BYTES) return; // demasiado pequeño: anuncio, sonido de botón...

  // Guardamos en la lista de la pestaña (creándola si es la primera vez).
  if (!sniffedByTab.has(details.tabId)) sniffedByTab.set(details.tabId, new Map());
  const list = sniffedByTab.get(details.tabId);
  // La clave del Map es la URL: si el reproductor pide el mismo vídeo muchas veces
  // (por trozos con "Range"), solo se guarda una entrada y se actualiza.
  list.set(details.url, { url: details.url, type: contentType.split(';')[0] || 'media', size, time: Date.now() });

  // Si hay demasiados, borramos el más antiguo (el primero que se insertó).
  if (list.size > SNIFF_MAX_PER_TAB) list.delete(list.keys().next().value);

  sniffUpdateBadge(details.tabId);
}

/**
 * Muestra en el icono de la extensión cuántos medios hay en esa pestaña
 * (el numerito que ves sobre el icono de IDM).
 * @param {number} tabId
 * @returns {void}
 */
function sniffUpdateBadge(tabId) {
  const count = sniffedByTab.get(tabId)?.size || 0;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#0a8f80' });
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' });
}

/**
 * Devuelve la lista de medios de una pestaña, del más reciente al más antiguo.
 * @param {number} tabId
 * @returns {{url:string, type:string, size:number, time:number}[]}
 */
function sniffList(tabId) {
  return [...(sniffedByTab.get(tabId)?.values() || [])].sort((a, b) => b.time - a.time);
}

/* ---------------------------------------------------------------------------
 * Conexión con el navegador: aquí "nos suscribimos" a los eventos de red.
 * ------------------------------------------------------------------------- */

chrome.webRequest.onHeadersReceived.addListener(
  sniffResponse,
  { urls: ['http://*/*', 'https://*/*'] }, // qué direcciones vigilamos
  ['responseHeaders'], // pedimos poder LEER las cabeceras (no modificarlas)
);

// Cuando una pestaña navega a otra página, la lista anterior ya no sirve.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return; // frameId 0 = la página principal (no iframes)
  sniffedByTab.delete(details.tabId);
  sniffUpdateBadge(details.tabId);
});

// Cuando se cierra una pestaña, liberamos su memoria.
chrome.tabs.onRemoved.addListener((tabId) => sniffedByTab.delete(tabId));
