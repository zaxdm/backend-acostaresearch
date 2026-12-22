'use strict';
// Montos inventados (21-dic-2026): la IA le dijo a un colaborador «El remanente de $16.30…». Solo se
// envían los precios del catálogo (soles y USD) y los fijos del prompt: Live S/ 100, pareja S/ 150,
// Live fuera del Perú S/ 110 y Turnitin S/ 15 o 4.50 USD. Cualquier otro monto pasa al equipo en silencio.
const MONTOS_FIJOS = [100, 150, 110, 15, 4.5];
const NUM = String.raw`\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
const MONEDA_ANTES = new RegExp(String.raw`(?:US\$|USD|U\$S|S\/\.?|\$|€|EUR|PEN)\s*(${NUM})(?![\d.,]*\d)`, 'gi');
const MONEDA_DESPUES = new RegExp(String.raw`(?<![\d.,])(${NUM})\s*(?:USD|US\$|d[oó]lares?|soles?|euros?|€|PEN)(?![\p{L}])`, 'giu');
function aNumero(crudo) {
  const s = crudo.replace(/\s/g, '');
  const decimal = s.match(/[.,](\d{1,2})$/);
  const entero = (decimal ? s.slice(0, -decimal[0].length) : s).replace(/[.,]/g, '');
  return Number(`${entero}.${decimal ? decimal[1] : '0'}`);
}
const centimos = (v) => Math.round(v * 100);
function montosPermitidos(planes = []) {
  const permitidos = new Set(MONTOS_FIJOS.map(centimos));
  for (const p of Array.isArray(planes) ? planes : []) {
    if (Number.isFinite(p?.priceCents)) permitidos.add(Math.round(p.priceCents));
    if (Number.isFinite(p?.priceUsdCents) && p.priceUsdCents > 0) permitidos.add(Math.round(p.priceUsdCents));
  }
  return permitidos;
}
/** Montos de dinero del texto que no son precios permitidos («$16.30», «20 soles»…). */
function montosNoPermitidos(texto = '', planes = []) {
  const permitidos = montosPermitidos(planes);
  const sinEnlaces = String(texto).replace(/https?:\/\/\S+/gi, ' ');
  const hallados = [...sinEnlaces.matchAll(MONEDA_ANTES), ...sinEnlaces.matchAll(MONEDA_DESPUES)].map((m) => m[1]);
  return hallados.filter((m) => !permitidos.has(centimos(aNumero(m))));
}
// Números de terceros (21-dic-2026): «El número +51 947 280 339 necesita que lo ayuden» no lo
// contesta la IA. Un teléfono es una tira de 9 o más dígitos (con +, espacios, guiones o puntos);
// el 923 095 940 de Acosta (con o sin +51) no cuenta.
const YAPE = '923095940';
function compartenTelefono(texto = '') {
  return (String(texto).match(/\+?\d[\d\s().-]{7,}\d/g) || []).some((tira) => {
    const digitos = tira.replace(/\D/g, '');
    const local = digitos.length === 11 && digitos.startsWith('51') ? digitos.slice(2) : digitos;
    return local.length >= 9 && local !== YAPE;
  });
}
function limpiarTexto(texto, appUrl, videosPermitidos = new Set(), { clienteActual = false, planes } = {}) {
  // Con «planes» se revisan los montos: uno inventado no se envía y la conversación pasa al equipo sin texto.
  if (planes !== undefined && montosNoPermitidos(texto, planes).length) return { texto: '', humano: true, nada: false, montoInventado: true };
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
module.exports = { limpiarTexto, limpiarAviso, avisoFijo, noNecesitaRespuesta, compartenTelefono, montosNoPermitidos };
