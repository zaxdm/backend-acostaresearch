'use strict';
const { aLista } = require('../../shared/utils/productosDeAyuda');
const { idDeYouTube } = require('../tutorials/tutorial.schema');
const PRODUCTOS = ['humanizador', 'tesis', 'informe', 'articulo', 'revision', 'tsp', 'similitud'];
const CACHE_VIDEO_MS = 6 * 3600000;
const TIMEOUT_VIDEO_MS = 3000;
const normalizar = (texto) => String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function enlacesPermitidos(videos) {
  return new Set(Object.values(videos).flatMap((url) => {
    const id = idDeYouTube(url);
    return id ? [`https://youtu.be/${id}`, `https://www.youtube.com/watch?v=${id}`, `https://youtube.com/watch?v=${id}`] : [];
  }));
}

function productoDelContexto(turnos) {
  for (const turno of [...turnos].reverse()) {
    const t = normalizar(turno.texto);
    // Una petición explícita de video manda sobre las menciones incidentales del trabajo.
    if (/(?:video|tutorial).*humanizador/.test(t)) return 'humanizador';
    if (/(?:video|tutorial).*(?:similitud|plagio)/.test(t)) return 'similitud';
    if (/articulo.{0,30}revision|revision sistematica|bibliometr|\breview\b/.test(t)) return 'revision';
    if (/\btsp\b|suficiencia profesional|experiencia laboral/.test(t)) return 'tsp';
    if (/informe|monografia|trabajo.{0,20}(?:curso|practicas)/.test(t)) return 'informe';
    if (/articulo|\bpaper\b|publicar.{0,20}revista/.test(t)) return 'articulo';
    if (/tesis|en pareja|metodo skill acosta/.test(t)) return 'tesis';
    if (/similitud|plagio/.test(t)) return 'similitud';
    if (/humaniz|turnitin|porcentaje de ia|patrones de ia/.test(t)) return 'humanizador';
  }
  return null;
}

function pideVideo(texto) {
  const t = normalizar(texto);
  return /\b(?:video|tutorial)\b/.test(t) && (
    /envi|manda|pasame|pasar|comparte|compartir|dame|dar|quiero ver|necesito|otro video|video disponible|no (?:esta disponible|funciona|abre|se ve)/.test(t)
    || /^(?:el )?(?:video|tutorial)[\s?!¿.]*$/.test(t.trim())
  );
}

// Solo afirmaciones del cliente; las ofertas del bot y las negaciones no prueban una compra.
function clienteDelContexto(turnos) {
  return turnos.some((turno) => {
    if (turno.rol && turno.rol !== 'usuario') return false;
    const t = normalizar(turno.texto);
    const pistas = /\b(?:ya (?:compre|compramos|pague|pagamos)|(?:lo|la) (?:compre|compramos)|(?:compre|compramos|pague|pagamos) (?:el|la) (?:metodo|humanizador|servicio|cuenta|codigo|conector|acceso|informe|articulo|tsp|tesis|huella|epicuro|edicion|sesiones|producto|licencia)|(?:compre|compramos) hace|(?:ya )?(?:tengo|tenemos) (?:ya )?(?:(?:el|la|mi|un|una) )?(?:servicio|metodo|cuenta|codigo|conector|acceso|humanizador|informes?|articulos?|tsp|tesis en pareja|huella ia|epicuro|edicion y traduccion|sesiones de aprendizaje|producto|licencia)|mi (?:cuenta|codigo|conector|tesis en la plataforma)|(?:los )?datos que ingrese al inicio)\b/g;
    for (const pista of t.matchAll(pistas)) {
      const antes = t.slice(0, pista.index);
      if (pista[0] === 'mi cuenta' && /\b(?:crear(?:me)?|creo|hacer(?:me)?|hago|registrar(?:me)?|registro)(?:\s+\w+){0,4}\s*$/.test(antes)) continue;
      if (!/\b(?:no|nunca|cuando|ojala)(?:\s+(?:lo|ya|aun|todavia|antes|yo))*\s*$/.test(antes)) return true;
    }
    return false;
  });
}

/** Lee la publicación vigente en cada respuesta; solo la disponibilidad se conserva seis horas. */
function crearVideos({ listar, fetchImpl = (...args) => fetch(...args), ahora = Date.now }) {
  const cache = new Map();
  const pendientes = new Map();
  async function disponible(id) {
    const anterior = cache.get(id);
    if (anterior && ahora() - anterior.verificadoAt < CACHE_VIDEO_MS) return anterior.disponible;
    if (pendientes.has(id)) return pendientes.get(id);
    const comprobacion = (async () => {
      let valor = anterior?.disponible ?? true;
      try {
        const url = new URL('https://www.youtube.com/oembed');
        url.searchParams.set('url', `https://www.youtube.com/watch?v=${id}`);
        url.searchParams.set('format', 'json');
        const r = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(TIMEOUT_VIDEO_MS) });
        if (r.status === 200) valor = true;
        else if ([401, 403, 404].includes(r.status)) valor = false;
        await r.body?.cancel();
      } catch { /* Red/timeout: se conserva el último resultado; sin él, se permite. */ }
      cache.set(id, { disponible: valor, verificadoAt: ahora() });
      return valor;
    })();
    pendientes.set(id, comprobacion);
    try { return await comprobacion; } finally { pendientes.delete(id); }
  }
  async function vigentes(productos = PRODUCTOS) {
    const filas = (await listar()).filter((t) => t.active !== false && idDeYouTube(t.videoUrl));
    const videos = {};
    await Promise.all(productos.map(async (producto) => {
      const candidatos = filas.filter((t) => aLista(t.productos).includes(producto));
      const prioridad = (t) => {
        const titulo = normalizar(t.titulo);
        if (!/^(?:empieza tu |humanizador academico en |baja tu similitud en )/.test(titulo)) return 4;
        return /en chatgpt\b/.test(titulo) ? 0 : /en claude\b/.test(titulo) ? 1 : /en grok\b/.test(titulo) ? 2 : 3;
      };
      candidatos.sort((a, b) => prioridad(a) - prioridad(b)
        || new Date(a.createdAt || 0) - new Date(b.createdAt || 0) || (a.orden || 0) - (b.orden || 0));
      for (const candidato of candidatos) {
        const id = idDeYouTube(candidato.videoUrl);
        if (await disponible(id)) { videos[producto] = `https://youtu.be/${id}`; break; }
      }
    }));
    return { videos, permitidos: enlacesPermitidos(videos) };
  }
  async function paraContexto(turnos) {
    const producto = productoDelContexto(turnos);
    if (clienteDelContexto(turnos)) return { videos: {}, permitidos: new Set(), producto, clienteActual: true };
    return { ...(producto ? await vigentes([producto]) : { videos: {}, permitidos: new Set() }), producto };
  }
  return { vigentes, paraContexto };
}
module.exports = { crearVideos, enlacesPermitidos, productoDelContexto, pideVideo, CACHE_VIDEO_MS, TIMEOUT_VIDEO_MS };
