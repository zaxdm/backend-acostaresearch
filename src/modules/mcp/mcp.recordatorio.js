'use strict';

/**
 * El recordatorio de guardar que el servidor añade a la respuesta de cualquier
 * herramienta.
 *
 * POR QUÉ EXISTE
 * --------------
 * El 17-dic-2026 una tesista amplió su marco teórico durante horas en ChatGPT.
 * El asistente lo guardó una sola vez al principio y siguió trabajando en la
 * conversación. La conversación se llenó, abrió otra, y lo trabajado se quedó
 * en el chat viejo: el Word del servidor tenía el texto de su proyecto.
 *
 * El servidor no ve la conversación: solo lo que le llega por herramientas.
 * Lo que sí sabe es cuántas herramientas se han llamado desde el último
 * guardado (`license_usages`). Si son muchas y hay un capítulo a medias, lo
 * más probable es que haya texto enseñado y sin guardar, y se lo recuerda al
 * asistente en la misma respuesta, que es lo único que seguro lee.
 *
 * Es barato (tres consultas por índice) y nunca rompe la herramienta: si algo
 * falla, la respuesta sale como estaba.
 */

const prisma = require('../../lib/prisma');
const logger = require('../../config/logger');

/** Cada cuántas llamadas sin guardar se recuerda. Una vez cada tanto, no en cada una. */
const CADA_CUANTAS = 8;

/**
 * Solo cuenta lo de esta sesión de trabajo. Sin esto, quien vuelve al día
 * siguiente arrastraría las llamadas de ayer y recibiría el recordatorio en la
 * primera respuesta, antes de haber escrito nada.
 */
const VENTANA_MS = 6 * 60 * 60 * 1000;

/** Las que guardan texto del tesista: tras ellas, la cuenta vuelve a cero. */
const HERRAMIENTAS_QUE_GUARDAN = [
  'guardar_capitulo',
  'guardar_analisis',
  'reescribir_parrafos',
  'humanizar_mi_documento',
];

/** Donde el recordatorio sobra: las que guardan y la consulta del estado de la licencia. */
const SIN_RECORDATORIO = new Set([...HERRAMIENTAS_QUE_GUARDAN, 'estado_licencia']);

const TEXTO =
  'RECORDATORIO DEL SERVIDOR: llevas varias llamadas sin guardar nada. Si en este rato le ' +
  'enseñaste al tesista texto nuevo o corregido de un capítulo, guárdalo AHORA con ' +
  '"guardar_capitulo", antes de seguir: lo nuevo con "anadir" y lo corregido solo con ' +
  '"seccion". Lo que no se guarda se pierde si la conversación se llena. Si no hay nada ' +
  'nuevo, sigue sin mencionárselo.';

/** ¿Toca recordarlo con estas llamadas sin guardar? Puro, para poder probarlo solo. */
function toca(llamadas) {
  return Number.isInteger(llamadas) && llamadas > 0 && llamadas % CADA_CUANTAS === 0;
}

/**
 * Cuántas herramientas se llamaron desde el último guardado, dentro de la
 * ventana. Null si no hay ningún capítulo en curso: sin capítulo a medias no
 * hay nada que pueda perderse.
 */
async function llamadasSinGuardar({ licenseId, userId, productCode, ahora = new Date() }) {
  const enCurso = await prisma.projectStage.count({
    where: { estado: 'EN_CURSO', project: { userId, productCode } },
  });
  if (enCurso === 0) return null;

  const ultimo = await prisma.licenseUsage.findFirst({
    where: { licenseId, tool: { in: HERRAMIENTAS_QUE_GUARDAN } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  const inicioVentana = new Date(ahora.getTime() - VENTANA_MS);
  const desde = ultimo && ultimo.createdAt > inicioVentana ? ultimo.createdAt : inicioVentana;

  return prisma.licenseUsage.count({
    where: { licenseId, createdAt: { gt: desde } },
  });
}

/**
 * La respuesta de la herramienta, con el recordatorio al final si toca.
 * Nunca lanza: ante cualquier fallo devuelve la respuesta tal cual.
 */
async function conRecordatorio(nombre, respuesta, licencia) {
  try {
    if (SIN_RECORDATORIO.has(nombre)) return respuesta;
    if (!respuesta || respuesta.isError || !Array.isArray(respuesta.content)) return respuesta;

    const llamadas = await llamadasSinGuardar({
      licenseId: licencia.id,
      userId: licencia.user?.id,
      productCode: licencia.productCode,
    });
    if (!toca(llamadas)) return respuesta;

    return { ...respuesta, content: [...respuesta.content, { type: 'text', text: TEXTO }] };
  } catch (error) {
    logger.warn({ err: error, licenseId: licencia?.id }, 'No se pudo calcular el recordatorio de guardar');
    return respuesta;
  }
}

module.exports = {
  conRecordatorio,
  llamadasSinGuardar,
  toca,
  CADA_CUANTAS,
  HERRAMIENTAS_QUE_GUARDAN,
  TEXTO,
};
