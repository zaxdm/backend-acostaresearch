'use strict';

const logger = require('../../config/logger');
const { sendMail } = require('../../lib/mailer');
const plantillas = require('../../lib/emailTemplates');
const huellaPlanes = require('./huella.planes');

/** Cuántos días antes de vencer sale el aviso. */
const DIAS_ANTES = 3;

/**
 * El aviso de «tu plan de Huella vence pronto» (10-dic-2026). Sale una sola vez
 * por fecha de vencimiento: se marca ANTES de mandar, así dos pasadas a la vez
 * no lo mandan dos veces. Si renueva, la fecha cambia y el de la nueva saldrá a
 * su hora. Un correo que falla no se reintenta: es un recordatorio, no una entrega.
 */
async function avisarPorVencer({ ahora = new Date(), enviar = sendMail } = {}) {
  const filas = await huellaPlanes.porVencer({ dias: DIAS_ANTES, ahora });
  let enviados = 0;
  for (const fila of filas) {
    const yaAvisado = fila.avisoVenceDe && new Date(fila.avisoVenceDe).getTime() === new Date(fila.expiresAt).getTime();
    if (yaAvisado || !fila.user?.email) continue;
    if (!(await huellaPlanes.marcarAvisado(fila))) continue;
    try {
      await enviar({
        to: fila.user.email,
        ...plantillas.huellaPorVencer({
          firstName: fila.user.firstName,
          topeDiario: fila.topeDiario,
          expiresAt: fila.expiresAt,
        }),
      });
      enviados += 1;
    } catch (error) {
      logger.error({ err: error, userId: fila.userId }, 'No se pudo avisar que vence el plan de Huella');
    }
  }
  return enviados;
}

module.exports = { avisarPorVencer, DIAS_ANTES };
