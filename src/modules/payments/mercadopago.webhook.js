'use strict';

const crypto = require('node:crypto');
const env = require('../../config/env');
const logger = require('../../config/logger');
const { avisarAlAdmin } = require('../../lib/notify');
const paymentRepository = require('./payment.repository');
const { mercadopagoProvider } = require('./providers/mercadopago.provider');

/**
 * El aviso de Mercado Pago (17-dic-2026).
 *
 * Sirve para el comprador que pagó y cerró la página sin volver a la web: sin
 * aviso, su pago se quedaría sin entregar. Lo que hace es lo mismo que haría el
 * navegador al volver: `paymentService.captureOrder` con la referencia, que
 * busca el pago en Mercado Pago, comprueba el importe y entrega. Si el
 * navegador llegó antes, responde «ya estaba confirmado» y no entrega dos veces.
 *
 * El contenido del aviso no se cree: solo se usa el id de la orden («ORD…»)
 * para leerla de la API. La firma (`x-signature`) se comprueba si está puesta la
 * clave secreta, para no gastar llamadas en avisos falsos.
 *
 * Devoluciones y contracargos: se anotan en la fila y se avisa al
 * administrador; el acceso se quita a mano (segunda etapa).
 */

const DEVUELTO = { refunded: 'MP_REEMBOLSO', charged_back: 'MP_CONTRACARGO' };
/** El evento «Order» del panel. La documentación lo nombra de las dos formas. */
const DE_ORDEN = new Set(['order', 'orders_v2']);

/**
 * ¿El aviso lo firmó Mercado Pago? Plantilla de su documentación:
 * `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, HMAC-SHA256 en hex con la
 * clave secreta del webhook. El id va en minúsculas; lo que no venga se quita.
 * Sin clave configurada no se comprueba (se acepta y se consulta a la API).
 */
function firmaValida({ firma, requestId, dataId }) {
  // Sin secreto no se puede comprobar la firma. En producción se RECHAZA (falla
  // cerrado, como Hotmart): antes se aceptaba, y un .env de producción sin el
  // secreto dejaba el webhook abierto a avisos sin firmar. El arranque en
  // producción exige el secreto (ver config/env), así que este caso no se da
  // allí; en desarrollo se acepta para poder probar el webhook sin configurarlo.
  if (!env.MERCADOPAGO_WEBHOOK_SECRET) return !env.isProduction;
  if (typeof firma !== 'string') return false;

  const partes = Object.fromEntries(
    firma.split(',').map((parte) => parte.split('=').map((trozo) => trozo.trim())),
  );
  if (!partes.ts || !partes.v1) return false;

  const manifiesto =
    (dataId ? `id:${String(dataId).toLowerCase()};` : '') +
    (requestId ? `request-id:${requestId};` : '') +
    `ts:${partes.ts};`;
  const esperado = crypto
    .createHmac('sha256', env.MERCADOPAGO_WEBHOOK_SECRET)
    .update(manifiesto)
    .digest('hex');

  const a = Buffer.from(esperado);
  const b = Buffer.from(partes.v1);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** El id de la orden y el tipo de aviso, vengan por la URL o en el cuerpo. */
function leerAviso(query = {}, body = {}) {
  const tipo = query.type ?? query.topic ?? body?.type ?? body?.topic ?? null;
  const dataId = query['data.id'] ?? query.id ?? body?.data?.id ?? null;
  return { tipo, dataId: dataId == null ? null : String(dataId) };
}

async function procesarAviso({ tipo, dataId }) {
  if (!DE_ORDEN.has(tipo) || !dataId) return { resultado: 'ignorado' };

  // Página de Mercado Pago (Epicuro): el id de la orden es el `providerOrderId`
  // de la fila. Cobro dentro de nuestra ventana: la fila guarda nuestra
  // referencia (`mp_…`), que la orden trae en `external_reference`; para
  // saberla hay que leer la orden.
  let fila = await paymentRepository.findByOrderId(mercadopagoProvider.code, dataId);
  const orden = await mercadopagoProvider.consultarOrden(dataId);
  const enLaVentana = !fila && /^mp_[0-9a-f-]{36}$/.test(orden.external_reference ?? '');
  if (enLaVentana) fila = await paymentRepository.findByOrderId(mercadopagoProvider.code, orden.external_reference);
  if (!fila) {
    logger.warn({ orden: dataId }, 'Mercado Pago: aviso de una orden que no es nuestra');
    return { resultado: 'ajeno' };
  }

  if (DEVUELTO[orden.status]) {
    const errorCode = DEVUELTO[orden.status];
    if (fila.errorCode === errorCode) return { resultado: 'ya_devuelto', paymentId: fila.id };
    await paymentRepository.marcarDevolucion(fila.id, {
      errorCode,
      rawResponse: { id: orden.id, status: orden.status, status_detail: orden.status_detail },
    });
    logger.warn({ paymentId: fila.id, userId: fila.userId, errorCode }, 'Mercado Pago: dinero devuelto');
    avisarAlAdmin({
      titulo: errorCode === 'MP_CONTRACARGO' ? 'Mercado Pago: contracargo' : 'Mercado Pago: reembolso',
      mensaje: `${fila.user?.firstName ?? 'Cliente'} · ${fila.plan?.name ?? ''} · quita el acceso a mano`,
      etiquetas: ['warning'],
    });
    return { resultado: 'devuelto', paymentId: fila.id };
  }

  if (orden.status !== 'processed') return { resultado: `sin_pagar:${orden.status}`, paymentId: fila.id };

  // Aquí y no arriba: `payment.service` carga los proveedores y la entrega.
  // eslint-disable-next-line global-require
  const paymentService = require('./payment.service');
  const cobro = await paymentService.captureOrder({
    userId: fila.userId,
    orderId: enLaVentana ? orden.external_reference : dataId,
    providerCode: mercadopagoProvider.code,
    ...(enLaVentana && { datosDelCobro: { mercadopago: { orden: dataId } } }),
  });
  return {
    resultado: cobro.alreadyProcessed ? 'ya_entregado' : 'entregado',
    paymentId: fila.id,
  };
}

module.exports = { firmaValida, leerAviso, procesarAviso };
