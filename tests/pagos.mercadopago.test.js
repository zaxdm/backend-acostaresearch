'use strict';

/**
 * Mercado Pago (API de Orders), 17-dic-2026: reemplaza a Culqi.
 *
 * Dos caminos: en nuestra web se cobra dentro de la ventana con el token de los
 * campos seguros o de Yape; desde Epicuro, en la página de Mercado Pago.
 *
 * Lo que se fija aquí:
 *  - que la orden se abre en soles con el importe del servidor, y que el
 *    comprador vuelve a la web (o a Epicuro);
 *  - que confirmar NO cree al navegador: lee la orden en Mercado Pago y solo
 *    entrega si está `processed` y por el importe exacto;
 *  - que un rechazo o un pago pendiente dejan la orden abierta;
 *  - que el aviso (webhook) entrega lo mismo, una sola vez, comprueba la firma
 *    y anota los reembolsos sin quitar nada solo.
 *
 * La red y la base son falsas, como en `pagos.pasarelas.test.js`.
 */

const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

function falsificar(ruta, exports) {
  const resuelta = require.resolve(ruta);
  require.cache[resuelta] = { id: resuelta, filename: resuelta, loaded: true, exports };
}

const SECRETO = 'secreto-del-webhook';
const envFalso = {
  mercadopagoEnabled: true,
  MERCADOPAGO_ACCESS_TOKEN: 'TEST-token-de-prueba-123',
  MERCADOPAGO_PUBLIC_KEY: 'TEST-llave-publica',
  MERCADOPAGO_WEBHOOK_SECRET: SECRETO,
  APP_URL: 'https://acostaresearch.com',
  apiPublicUrl: 'https://api.acostaresearch.com',
  API_PREFIX: '/api/v1',
};

const PLAN = { id: 'plan-1', code: 'BASICO', name: 'Plan Básico', words: 10000, active: true, priceCents: 5000, kind: 'WORDS' };

const pagos = new Map();
const llamadas = { fail: [], noteAttempt: [], entregas: [], fetch: [], devoluciones: [], avisos: [] };
let respuestasFetch = [];

falsificar('../src/config/env', envFalso);
falsificar('../src/config/logger', { info() {}, warn() {}, error() {} });
falsificar('../src/lib/notify', { avisarAlAdmin: (aviso) => llamadas.avisos.push(aviso) });
falsificar('../src/modules/billing/billing.repository', {
  findPlanByCode: async (code) => (code === PLAN.code ? PLAN : null),
});
falsificar('../src/modules/billing/billing.service', { getBalance: async () => ({ words: 0 }) });
falsificar('../src/modules/billing/discount.service', { resolve: async () => null });
falsificar('../src/modules/licensing/license.repository', { findById: async () => null, listForUser: async () => [] });
falsificar('../src/modules/payments/proof.storage', { borrar: async () => {} });
falsificar('../src/modules/payments/payment.delivery', {
  entregarPago: async ({ payment, captura, estadoEsperado }) => {
    llamadas.entregas.push({ payment, captura, estadoEsperado });
    for (const fila of pagos.values()) if (fila.id === payment.id) fila.status = 'PAID';
    return { pack: { id: 'pack-1' } };
  },
});
falsificar('../src/modules/payments/payment.repository', {
  create: async (data) => {
    const fila = { id: `pay-${pagos.size + 1}`, status: 'PENDING', ...data };
    pagos.set(`${data.provider}:${data.providerOrderId}`, fila);
    return fila;
  },
  findByOrderId: async (provider, orderId) => {
    const fila = pagos.get(`${provider}:${orderId}`);
    return fila ? { ...fila, plan: PLAN, user: { id: fila.userId, firstName: 'Ana', email: 'ana@correo.pe' } } : null;
  },
  findPack: async () => ({ id: 'pack-1' }),
  fail: async (id, datos) => {
    llamadas.fail.push({ id, ...datos });
    for (const fila of pagos.values()) if (fila.id === id) fila.status = 'FAILED';
  },
  noteAttempt: async (id, datos) => llamadas.noteAttempt.push({ id, ...datos }),
  cancelOtherOpen: async () => 0,
  marcarDevolucion: async (id, datos) => {
    llamadas.devoluciones.push({ id, ...datos });
    for (const fila of pagos.values()) if (fila.id === id) fila.errorCode = datos.errorCode;
  },
});

global.fetch = async (url, opciones = {}) => {
  llamadas.fetch.push({ url, opciones, cuerpo: opciones.body ? JSON.parse(opciones.body) : null });
  const siguiente = respuestasFetch.shift();
  if (!siguiente) throw new Error(`fetch inesperado a ${url}`);
  return {
    status: siguiente.status,
    ok: siguiente.status >= 200 && siguiente.status < 300,
    text: async () => JSON.stringify(siguiente.body),
  };
};

const paymentService = require('../src/modules/payments/payment.service');
const webhook = require('../src/modules/payments/mercadopago.webhook');

test.beforeEach(() => {
  pagos.clear();
  for (const lista of Object.values(llamadas)) lista.length = 0;
  respuestasFetch = [];
  envFalso.MERCADOPAGO_WEBHOOK_SECRET = SECRETO;
});

const ORDEN = 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9';

const EPICURO = 'https://epicuro.ai/planes?pago=mercadopago';

/** Abre una orden para la página de Mercado Pago (Epicuro), con su respuesta. */
async function abrir(opciones = {}) {
  respuestasFetch.push({
    status: 201,
    body: { id: ORDEN, status: 'created', checkout_url: `https://www.mercadopago.com.pe/checkout/v1/redirect?order_id=${ORDEN}` },
  });
  return paymentService.createOrder({
    userId: 'user-1', planCode: 'BASICO', providerCode: 'MERCADOPAGO', volverA: EPICURO, ...opciones,
  });
}

/** Una orden de `GET /v1/orders/{id}`. */
function ordenMp({ status = 'processed', detalle = 'accredited', monto = '50.00', pagado, moneda = 'PEN', id = ORDEN } = {}) {
  return {
    status: 200,
    body: {
      id,
      status,
      status_detail: detalle,
      total_amount: monto,
      total_paid_amount: pagado ?? (status === 'processed' ? monto : '0.00'),
      currency: moneda,
      external_reference: 'mp_ref',
      transactions: { payments: [{ id: 'PAY01', status, status_detail: detalle, payment_method: { id: 'visa' } }] },
    },
  };
}

// ── Abrir la orden ─────────────────────────────────────────────────────────

test('se ofrece Mercado Pago en soles, con la llave pública para los campos seguros', () => {
  const mp = paymentService.listProviders().find((p) => p.code === 'MERCADOPAGO');
  assert.ok(mp);
  assert.equal(mp.currency, 'PEN');
  assert.equal(mp.publicKey, 'TEST-llave-publica');
});

test('sin token de Mercado Pago no se ofrece', () => {
  envFalso.mercadopagoEnabled = false;
  try {
    assert.equal(paymentService.listProviders().some((p) => p.code === 'MERCADOPAGO'), false);
  } finally {
    envFalso.mercadopagoEnabled = true;
  }
});

test('desde Epicuro abre la orden en soles con el precio del servidor y la vuelta a Epicuro', async () => {
  const orden = await abrir();

  assert.equal(orden.orderId, ORDEN);
  assert.equal(orden.approveUrl, `https://www.mercadopago.com.pe/checkout/v1/redirect?order_id=${ORDEN}`);
  assert.equal(orden.amountCents, 5000);
  assert.equal(orden.currency, 'PEN');

  const { url, opciones, cuerpo } = llamadas.fetch[0];
  assert.equal(url, 'https://api.mercadopago.com/v1/orders');
  assert.equal(opciones.headers.Authorization, 'Bearer TEST-token-de-prueba-123');
  assert.match(opciones.headers['X-Idempotency-Key'], /^mp_[0-9a-f-]{36}$/);
  assert.equal(cuerpo.type, 'online');
  assert.equal(cuerpo.processing_mode, 'manual');
  assert.equal(cuerpo.total_amount, '50.00');
  assert.equal(cuerpo.items[0].unit_price, '50.00');
  assert.match(cuerpo.external_reference, /^mp_[0-9a-f-]{36}$/);
  assert.equal(cuerpo.config.online.success_url, EPICURO);
  assert.equal(cuerpo.config.online.auto_return, 'approved');
});

test('si Mercado Pago no abre la orden, no se guarda ningún pago', async () => {
  respuestasFetch.push({ status: 400, body: { message: 'invalid' } });
  await assert.rejects(
    () => paymentService.createOrder({ userId: 'user-1', planCode: 'BASICO', providerCode: 'MERCADOPAGO', volverA: EPICURO }),
    /No pudimos iniciar el pago/,
  );
  assert.equal(pagos.size, 0);
});

// ── Confirmar al volver ────────────────────────────────────────────────────

const capturar = (userId = 'user-1') =>
  paymentService.captureOrder({ userId, orderId: ORDEN, providerCode: 'MERCADOPAGO' });

test('al volver, lee la orden y entrega si está pagada', async () => {
  await abrir();
  respuestasFetch.push(ordenMp());

  const r = await capturar();

  assert.equal(r.alreadyProcessed, false);
  assert.equal(llamadas.entregas.length, 1);
  assert.equal(llamadas.entregas[0].captura.captureId, 'PAY01');
  assert.equal(llamadas.fetch[1].url, `https://api.mercadopago.com/v1/orders/${ORDEN}`);
});

test('pago rechazado: no entrega, el pago sigue abierto y se puede reintentar', async () => {
  await abrir();
  respuestasFetch.push(ordenMp({ status: 'failed', detalle: 'rejected_by_issuer' }));

  await assert.rejects(capturar, (error) => error.statusCode === 402 && /otra tarjeta/.test(error.message));
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(llamadas.fail.length, 0);
  assert.equal(llamadas.noteAttempt[0].errorCode, 'rejected_by_issuer');
  assert.equal(pagos.get(`MERCADOPAGO:${ORDEN}`).status, 'PENDING');
});

test('orden sin pagar o en revisión: no entrega ni da el pago por fallido', async () => {
  await abrir();
  respuestasFetch.push(ordenMp({ status: 'processing', detalle: 'in_process' }));
  await assert.rejects(capturar, /pendiente/);
  respuestasFetch.push(ordenMp({ status: 'created', detalle: 'created' }));
  await assert.rejects(capturar, /Todavía no vemos tu pago/);
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(llamadas.fail.length, 0);
});

test('si Mercado Pago cobró otro importe u otra moneda, no se entrega nada', async () => {
  await abrir();
  respuestasFetch.push(ordenMp({ monto: '1.00' }));
  await assert.rejects(capturar, /no coincide/);
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(llamadas.fail[0].errorCode, 'AMOUNT_MISMATCH');
});

test('una orden de Mercado Pago no se confirma desde otra cuenta', async () => {
  await abrir();
  await assert.rejects(() => capturar('otra'), /No encontramos ese pago/);
});

// ── El aviso ───────────────────────────────────────────────────────────────

function firmar({ dataId, requestId = 'req-1', ts = '1704908010', secreto = SECRETO }) {
  const v1 = crypto
    .createHmac('sha256', secreto)
    .update(`id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`)
    .digest('hex');
  return { firma: `ts=${ts},v1=${v1}`, requestId, dataId };
}

test('la firma del aviso se comprueba con la clave secreta', () => {
  assert.equal(webhook.firmaValida(firmar({ dataId: ORDEN })), true);
  assert.equal(webhook.firmaValida(firmar({ dataId: '123456', secreto: 'otra' })), false);
  assert.equal(webhook.firmaValida({ firma: undefined, requestId: 'r', dataId: '1' }), false);
  assert.equal(webhook.firmaValida({ ...firmar({ dataId: '123456' }), dataId: '999' }), false);
});

test('sin clave secreta configurada el aviso se acepta (el pago se consulta igual)', () => {
  envFalso.MERCADOPAGO_WEBHOOK_SECRET = undefined;
  assert.equal(webhook.firmaValida({ firma: undefined, requestId: null, dataId: '1' }), true);
});

test('el id y el tipo se leen de la URL o del cuerpo', () => {
  assert.deepEqual(webhook.leerAviso({ type: 'payment', 'data.id': '77' }, {}), { tipo: 'payment', dataId: '77' });
  assert.deepEqual(webhook.leerAviso({}, { type: 'payment', data: { id: 78 } }), { tipo: 'payment', dataId: '78' });
});

test('el aviso de una orden pagada entrega, y repetido no entrega dos veces', async () => {
  await abrir();

  respuestasFetch.push(ordenMp(), ordenMp());
  const primero = await webhook.procesarAviso({ tipo: 'order', dataId: ORDEN });
  assert.equal(primero.resultado, 'entregado');

  respuestasFetch.push(ordenMp());
  const segundo = await webhook.procesarAviso({ tipo: 'order', dataId: ORDEN });
  assert.equal(segundo.resultado, 'ya_entregado');
  assert.equal(llamadas.entregas.length, 1);
});

test('el aviso de una orden que no es nuestra, o de otro tipo, no toca nada', async () => {
  assert.equal((await webhook.procesarAviso({ tipo: 'payment', dataId: '1' })).resultado, 'ignorado');
  assert.equal(llamadas.fetch.length, 0);
  // Una orden ajena se lee (podría ser un cobro de nuestra ventana) y se descarta.
  respuestasFetch.push(ordenMp({ id: 'ORDOTRATIENDA1' }));
  assert.equal((await webhook.procesarAviso({ tipo: 'order', dataId: 'ORDOTRATIENDA1' })).resultado, 'ajeno');
  assert.equal(llamadas.entregas.length, 0);
});

test('un reembolso se anota y avisa una sola vez, sin quitar el acceso solo', async () => {
  await abrir();
  respuestasFetch.push(ordenMp({ status: 'refunded', detalle: 'refunded' }));
  assert.equal((await webhook.procesarAviso({ tipo: 'order', dataId: ORDEN })).resultado, 'devuelto');
  respuestasFetch.push(ordenMp({ status: 'refunded', detalle: 'refunded' }));
  assert.equal((await webhook.procesarAviso({ tipo: 'order', dataId: ORDEN })).resultado, 'ya_devuelto');

  assert.equal(llamadas.devoluciones.length, 1);
  assert.equal(llamadas.devoluciones[0].errorCode, 'MP_REEMBOLSO');
  assert.equal(llamadas.avisos.length, 1);
  assert.match(llamadas.avisos[0].mensaje, /a mano/);
});

// ── Cobro dentro de nuestra ventana (Checkout API) ─────────────────────────

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const ORDEN_VENTANA = 'ORDTST01MA296EPNC2HDNAVNWQNR9ASQ';

/** Nuestra web: solo la referencia, sin llamar a Mercado Pago. */
function abrirVentana() {
  return paymentService.createOrder({ userId: 'user-1', planCode: 'BASICO', providerCode: 'MERCADOPAGO' });
}

/** La orden que devuelve Mercado Pago al cobrar con el token. */
function cobroMp(ref, { status = 'processed', detalle = 'accredited', http = 201, pagoDetalle = detalle, seguridad, metodo = 'visa' } = {}) {
  const orden = {
    id: ORDEN_VENTANA,
    status,
    status_detail: detalle,
    total_amount: '50.00',
    total_paid_amount: status === 'processed' ? '50.00' : '0.00',
    currency: 'PEN',
    external_reference: ref,
    transactions: {
      payments: [{ id: 'PAY01V', status, status_detail: pagoDetalle, payment_method: { id: metodo, transaction_security: seguridad } }],
    },
  };
  // El rechazo llega como 402 con la orden dentro de `data` (visto en pruebas).
  return { status: http, body: http === 402 ? { errors: [{ code: 'failed' }], data: orden } : orden };
}

const TARJETA = { medio: 'tarjeta', token: TOKEN, metodo: 'visa', tipo: 'credit_card', cuotas: 1, documento: { tipo: 'DNI', numero: '12345678' } };

const cobrarVentana = (orderId, mercadopago = TARJETA) =>
  paymentService.captureOrder({ userId: 'user-1', orderId, providerCode: 'MERCADOPAGO', datosDelCobro: { mercadopago } });

test('nuestra web abre solo la referencia, sin ir a la página de Mercado Pago', async () => {
  const orden = await abrirVentana();
  assert.match(orden.orderId, /^mp_[0-9a-f-]{36}$/);
  assert.equal(orden.approveUrl, null);
  assert.equal(llamadas.fetch.length, 0);
});

test('con tarjeta cobra al momento con el importe del servidor y pide 3-D Secure si hay riesgo', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId));

  const r = await cobrarVentana(orderId);

  assert.equal(r.alreadyProcessed, false);
  assert.equal(llamadas.entregas.length, 1);
  assert.equal(llamadas.entregas[0].captura.captureId, 'PAY01V');
  const { url, opciones, cuerpo } = llamadas.fetch[0];
  assert.equal(url, 'https://api.mercadopago.com/v1/orders');
  assert.ok(opciones.headers['X-Idempotency-Key'].startsWith(`${orderId}:`));
  assert.equal(cuerpo.processing_mode, 'automatic');
  assert.equal(cuerpo.total_amount, '50.00');
  assert.equal(cuerpo.external_reference, orderId);
  assert.deepEqual(cuerpo.transactions.payments[0].payment_method, {
    id: 'visa', type: 'credit_card', token: TOKEN, installments: 1, statement_descriptor: 'ACOSTA RESEARCH',
  });
  assert.equal(cuerpo.transactions.payments[0].amount, '50.00');
  assert.equal(cuerpo.payer.email, 'ana@correo.pe');
  assert.deepEqual(cuerpo.payer.identification, { type: 'DNI', number: '12345678' });
  assert.equal(cuerpo.capture_mode, 'automatic_async');
  assert.deepEqual(cuerpo.config.online.transaction_security, { validation: 'on_fraud_risk', liability_shift: 'required' });
});

test('con Yape cobra con el celular y sin 3-D Secure', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId));

  await cobrarVentana(orderId, { medio: 'yape', token: TOKEN, celular: '987654321', documento: { tipo: 'DNI', numero: '12345678' } });

  const { cuerpo } = llamadas.fetch[0];
  assert.deepEqual(cuerpo.transactions.payments[0].payment_method, { id: 'yape', type: 'debit_card', token: TOKEN, installments: 1 });
  assert.deepEqual(cuerpo.payer.phone, { area_code: '51', number: '987654321' });
  assert.equal(cuerpo.config, undefined);
  assert.equal(llamadas.entregas.length, 1);
});

test('rechazo del banco (402): dice por qué, no entrega y deja reintentar', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId, { status: 'failed', detalle: 'failed', http: 402, pagoDetalle: 'insufficient_amount' }));

  await assert.rejects(() => cobrarVentana(orderId), (e) => e.statusCode === 402 && /saldo suficiente/.test(e.message));
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(llamadas.fail.length, 0);
  assert.equal(llamadas.noteAttempt[0].errorCode, 'insufficient_amount');
  assert.equal(pagos.get(`MERCADOPAGO:${orderId}`).status, 'PENDING');
});

test('Yape rechazado sin motivo conocido: el aviso habla de Yape, no de tarjeta', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId, { status: 'failed', detalle: 'failed', http: 402, pagoDetalle: 'rejected_by_issuer', metodo: 'yape' }));

  await assert.rejects(
    () => cobrarVentana(orderId, { medio: 'yape', token: TOKEN, celular: '987654321', documento: { tipo: 'DNI', numero: '12345678' } }),
    (e) => e.statusCode === 402 && /^Yape no aprobó/.test(e.message) && !/otra tarjeta/.test(e.message),
  );
  assert.equal(pagos.get(`MERCADOPAGO:${orderId}`).status, 'PENDING');
});

test('pago en revisión: no entrega, no da por fallido y pide no repetir', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId, { status: 'processing', detalle: 'in_process' }));
  await assert.rejects(() => cobrarVentana(orderId), /revisión.*No lo repitas/);
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(llamadas.fail.length, 0);
});

test('3-D Secure: devuelve la verificación y, al terminar, confirma leyendo esa orden', async () => {
  const { orderId } = await abrirVentana();
  const url = 'https://www.mercadopago.com.pe/auth/card/validation/pages/remedies/abc?display_mode=self_hosted';
  respuestasFetch.push(cobroMp(orderId, { status: 'action_required', detalle: 'pending_challenge', seguridad: { url } }));

  const r = await cobrarVentana(orderId);
  assert.equal(r.requiresAuthentication, true);
  assert.deepEqual(r.verificacion, { url, orden: ORDEN_VENTANA });
  assert.equal(llamadas.entregas.length, 0);

  respuestasFetch.push({ status: 200, body: cobroMp(orderId).body });
  await cobrarVentana(orderId, { orden: ORDEN_VENTANA });
  assert.equal(llamadas.fetch[1].url, `https://api.mercadopago.com/v1/orders/${ORDEN_VENTANA}`);
  assert.equal(llamadas.entregas.length, 1);
});

test('una orden de Mercado Pago de otro pago no se acepta como pagada', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push({ status: 200, body: cobroMp('mp_00000000-0000-0000-0000-000000000000').body });
  await assert.rejects(() => cobrarVentana(orderId, { orden: ORDEN_VENTANA }), /No pudimos comprobar/);
  assert.equal(llamadas.entregas.length, 0);
  assert.equal(pagos.get(`MERCADOPAGO:${orderId}`).status, 'PENDING');
});

test('sin token ni orden no se llama a Mercado Pago', async () => {
  const { orderId } = await abrirVentana();
  await assert.rejects(
    () => paymentService.captureOrder({ userId: 'user-1', orderId, providerCode: 'MERCADOPAGO' }),
    /Escribe los datos/,
  );
  assert.equal(llamadas.fetch.length, 0);
});

test('el aviso entrega un cobro de la ventana buscando por nuestra referencia', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push({ status: 200, body: cobroMp(orderId).body }, { status: 200, body: cobroMp(orderId).body });

  const r = await webhook.procesarAviso({ tipo: 'order', dataId: ORDEN_VENTANA });
  assert.equal(r.resultado, 'entregado');
  assert.equal(llamadas.entregas.length, 1);
});

test('lo que manda el navegador para Mercado Pago se valida', () => {
  const { captureBodySchema } = require('../src/modules/payments/payment.schema');
  assert.equal(captureBodySchema.safeParse({ mercadopago: TARJETA }).success, true);
  assert.equal(captureBodySchema.safeParse({ mercadopago: { orden: ORDEN_VENTANA } }).success, true);
  assert.equal(captureBodySchema.safeParse({ mercadopago: { ...TARJETA, metodo: undefined } }).success, false);
  assert.equal(captureBodySchema.safeParse({ mercadopago: { medio: 'yape', token: TOKEN, celular: '12345' } }).success, false);
  assert.equal(captureBodySchema.safeParse({ mercadopago: { ...TARJETA, importe: 1 } }).success, false);
});

// ── Antifraude (18-dic-2026) ───────────────────────────────────────────────

test('manda el dispositivo en la cabecera y qué se compra, para el antifraude', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId));
  await cobrarVentana(orderId, { ...TARJETA, dispositivo: 'armor.abc123.def' });

  const { opciones, cuerpo } = llamadas.fetch[0];
  assert.equal(opciones.headers['X-meli-session-id'], 'armor.abc123.def');
  assert.deepEqual(cuerpo.items, [{ title: 'Plan Básico', unit_price: '50.00', quantity: 1, external_code: 'BASICO' }]);
  assert.equal(JSON.stringify(cuerpo).includes('armor'), false);
});

test('sin identificador del dispositivo se cobra igual, sin la cabecera', async () => {
  const { orderId } = await abrirVentana();
  respuestasFetch.push(cobroMp(orderId));
  await cobrarVentana(orderId, TARJETA);
  assert.equal('X-meli-session-id' in llamadas.fetch[0].opciones.headers, false);
  assert.equal(llamadas.entregas.length, 1);
});

test('un dispositivo con caracteres raros se ignora y no frena el pago', () => {
  const { captureBodySchema } = require('../src/modules/payments/payment.schema');
  const r = captureBodySchema.safeParse({ mercadopago: { ...TARJETA, dispositivo: 'a\r\nX-Otra: 1' } });
  assert.equal(r.success, true);
  assert.equal(r.data.mercadopago.dispositivo, undefined);
});

test('un rechazo por seguridad o por importe no culpa al banco ni a Yape', async () => {
  for (const [detalle, patron] of [['high_risk', /por seguridad/], ['invalid_transaction_amount', /importe/]]) {
    const { orderId } = await abrirVentana();
    const orden = cobroMp(orderId, { status: 'failed', detalle }).body;
    respuestasFetch.push({ status: 402, body: { data: orden.data ?? orden } });
    await assert.rejects(() => cobrarVentana(orderId, TARJETA), (e) => patron.test(e.message) && !/banco/.test(e.message));
  }
});
