'use strict';

const logger = require('../../config/logger');

/** Después de confirmar el alta, fuera de su transacción. Nunca impide crear la cuenta. */
async function activarPendientes(usuario, opciones) {
  const email = usuario?.email?.trim().toLowerCase();
  if (!usuario?.id || !email || email.endsWith('.invalid') || usuario.trialLinkId || usuario.acostaiaId) return;
  try {
    // Carga diferida: el servicio de licencias también usa el repositorio de usuarios.
    await require('./license.service').activarPorCorreo({ userId: usuario.id, email, ...opciones });
  } catch (error) {
    logger.error({ err: error, userId: usuario.id }, 'No se pudieron activar las compras pendientes tras el alta');
  }
}

module.exports = activarPendientes;
