'use strict';
function limpiarTexto(texto, appUrl, videosPermitidos = new Set(), { clienteActual = false } = {}) {
  let rechazado = false;
  // Messenger e Instagram no interpretan Markdown: los ** saldrían tal cual.
  const limpio = texto.replace(/\[\[(PERSONA|NADA)\]\]/g, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '')
    .replace(/(?:🎥\s*)?VIDEO DEMOSTRATIVO\s*:?\s*/gi, '').replace(/https?:\/\/[^\s<>\])]+/gi, (enlace) => {
    const url = enlace.replace(/[.,;!]+$/, '');
    try {
      const destino = new URL(url);
      const app = new URL(appUrl);
      if (videosPermitidos.has(url) || (destino.origin === app.origin && (['/planes', '/perfil'].includes(destino.pathname) || (clienteActual && destino.pathname === '/perfil/avance')) && !destino.username && !destino.password && !destino.search)) return url;
    } catch { /* Los enlaces inválidos tampoco se envían. */ }
    rechazado = true;
    return '';
  }).trim();
  return rechazado
    ? { texto: clienteActual ? 'Te paso con una persona del equipo para ayudarte.' : `Puedes consultar nuestros productos y comprar en ${appUrl.replace(/\/+$/, '')}/planes. Te paso con una persona del equipo para ayudarte.`, humano: true }
    : { texto: limpio, humano: texto.includes('[[PERSONA]]'), nada: texto.includes('[[NADA]]') && !texto.includes('[[PERSONA]]') };
}
// No responder por responder (11-dic-2026): gracias, risas y emojis sueltos nunca piden respuesta;
// Los acuses solo se contestan ante una oferta final de sí/no del bot.
const CIERRE = /^(?:(?:ok |ya )?(?:muchas |mil )?gracias+(?: (?:a ti|igual|por todo|por la info(?:rmaci[oó]n)?))?|de nada|(?:ja|je|ji){2,}|bendiciones|saludos|buenas noches|hasta (?:luego|ma[nñ]ana)|chao|bye)$/i;
const ACUSE = /^(?:(?:ok(?:ey|ay|is|i|a)?|vale|ya|listo|perfecto|genial|excelente|entendido|entiendo|de acuerdo|bien|bueno|ah ok|dale|de una|gracias|muchas gracias)\s*)+$/i;
function ofreceEnPregunta(texto = '') {
  // Una pregunta abierta o pedirle que envíe un archivo no ofrecen nada al cliente.
  const limpio = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const pregunta = limpio.match(/(?:^|[.!?¿\n])\s*([^.!?¿\n]+)\?[^\p{L}\p{N}]*$/u)?.[1]?.trim();
  if (!pregunta) return false;
  return /^(?:(?:quieres|deseas|te gustaria|te interesa|necesitas|te animas)(?:\s|$)|(?:te|les) (?:ayudo|ayudamos|paso|pasamos|envio|enviamos|mando|mandamos|muestro|mostramos|explico|explicamos|activo|activamos|comparto|compartimos)(?:\s|$)|(?:puedo|podemos) (?:ayudarte|ayudarles|enviarte|enviarles|mandarte|pasarte|mostrarte|explicarte|compartirte|activarte)(?:\s|$))/.test(pregunta)
    && !/\b(?:me|nos) (?:envias|mandas|pasas|compartes|dices)\b|\b(?:enviar|mandar|compartir)(?:me|nos)?\b|\b(?:pasarme|compartirme|pasarnos)\b/.test(pregunta);
}
function noNecesitaRespuesta(texto = '', ultimoDelBot = '') {
  const t = texto.normalize('NFC').replace(/[\s.,;:!¡?¿~*_-]+/g, ' ').trim();
  if (!t) return false;
  if (!/[\p{L}\p{N}]/u.test(t)) return true; // solo emojis o signos
  const palabras = t.replace(/[^\p{L}\p{N} ]/gu, '').trim();
  if (CIERRE.test(palabras)) return true;
  const acuse = palabras.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/([a-z])\1+/gi, '$1');
  return ACUSE.test(acuse) && !ofreceEnPregunta(ultimoDelBot);
}
// La respuesta pública bajo el comentario: corta, sin enlaces ni precios (eso va por privado).
function limpiarAviso(texto = '') {
  const limpio = texto.replace(/\[\[[A-Z]+\]\]/g, '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/^#{1,6}\s+/gm, '')
    .replace(/\s*\n+\s*/g, ' ').replace(/^["«]+|["»]+$/g, '').trim();
  if (!limpio || /https?:|www\.|\.com|S\/\s*\d|\d+[.,]\d{2}|\/prueba/i.test(limpio)) return '';
  if (limpio.length <= 200) return limpio;
  const corte = limpio.slice(0, 200);
  return corte.slice(0, corte.lastIndexOf(' ')).replace(/[,;:]$/, '') + '…';
}
// Si no hay respuesta de la IA (ya recibió la info antes), una frase fija que cambia de comentario en comentario.
const AVISOS = [
  (n) => `¡Te escribimos por mensaje directo${n}! 📩`,
  (n) => `¡Gracias por comentar${n}! Te dejamos la info por mensaje privado 📩`,
  (n) => `¡Listo${n}! Revisa tus mensajes, ahí te explicamos todo 🙌`,
  (n) => `¡Hola${n}! Te enviamos los detalles por interno 😊`,
  (n) => `¡Ya te escribimos por privado${n}! Cualquier duda, nos dices por ahí 📩`,
];
function avisoFijo(e = {}) {
  const nombre = e.canal === 'facebook' ? String(e.nombre || '').trim().split(/\s+/)[0] : '';
  const n = nombre ? `, ${nombre}` : '';
  let i = 0;
  for (const ch of String(e.comentarioId || e.evento || '')) i = (i * 31 + ch.charCodeAt(0)) % AVISOS.length;
  return AVISOS[i](n);
}
module.exports = { limpiarTexto, limpiarAviso, avisoFijo, noNecesitaRespuesta };
