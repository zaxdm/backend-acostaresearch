'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ruta = require.resolve('../src/config/env');
require.cache[ruta] = { id: ruta, filename: ruta, loaded: true, exports: { CULQI_SECRET_KEY: 'sk_test_falsa' } };
const { culqiProvider, CulqiError } = require('../src/modules/payments/providers/culqi.provider');
const payment = { id: 'p1', userId: 'u1', amountCents: 5000, currency: 'PEN',
  plan: { code: 'BASICO', name: 'Básico' },
  user: { email: 'ana@example.com', firstName: ' Ana María ', lastName: ' Pérez ' } };

test('envía todos los datos reales disponibles, sin vacíos ni dirección o teléfono inventados', async (t) => {
  let cuerpo;
  t.mock.method(global, 'fetch', async (_url, opciones) => {
    cuerpo = JSON.parse(opciones.body);
    return { ok: true, status: 201, text: async () => JSON.stringify({ object: 'charge', outcome: { type: 'venta_exitosa' } }) };
  });
  await culqiProvider.captureOrder('cq_1', { payment, token: 'tkn_test', deviceFingerprint: 'huella-original' });
  assert.deepEqual(cuerpo.antifraud_details, { first_name: 'Ana María', last_name: 'Pérez', country_code: 'PE', device_finger_print_id: 'huella-original' });
  assert.equal(cuerpo.amount, payment.amountCents);
  assert.equal(cuerpo.email, payment.user.email);
  assert.ok(Object.values(cuerpo.antifraud_details).every(Boolean));

  await culqiProvider.captureOrder('cq_1', { payment: { ...payment, user: { email: 'ana@example.com', firstName: '   ', lastName: null, pais: 'CO' } }, token: 'tkn_test' });
  // pais es la etiqueta del captador: no afirma que Ana viva en Colombia.
  assert.deepEqual(cuerpo.antifraud_details, { country_code: 'PE' });
  await culqiProvider.captureOrder('cq_1', { payment: { ...payment, user: { ...payment.user, firstName: 'A'.repeat(80), lastName: 'B'.repeat(80) } }, token: 'tkn_test' });
  assert.equal(cuerpo.antifraud_details.first_name.length, 50);
  assert.equal(cuerpo.antifraud_details.last_name.length, 50);
});

test('REVIEW → 3DS repite token, huella y antifraud_details completos', async (t) => {
  const cuerpos = [];
  t.mock.method(global, 'fetch', async (_url, opciones) => {
    cuerpos.push(JSON.parse(opciones.body));
    const body = cuerpos.length === 1 ? { action_code: 'REVIEW' } : { object: 'charge', outcome: { type: 'venta_exitosa' } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  });
  const datos = { payment, token: 'tkn_test', deviceFingerprint: 'huella-original' };
  assert.equal((await culqiProvider.captureOrder('cq_1', datos)).requiresAuthentication, true);
  assert.equal((await culqiProvider.captureOrder('cq_1', { ...datos, authentication3DS: { eci: '05' } })).captured, true);
  assert.equal(cuerpos[0].source_id, cuerpos[1].source_id);
  assert.deepEqual(cuerpos[0].antifraud_details, cuerpos[1].antifraud_details);
});

test('invalid_merchant e intermitencia indican cambiar medio; banco y tarjeta extranjera conservan su mensaje', () => {
  for (const body of [{ decline_code: 'invalid_merchant' }, { type: 'operacion_denegada', code: 'DNGA0323' }, { type: 'operacion_denegada', code: 'DNGA0323', decline_code: 'processing_error' }]) {
    const error = new CulqiError('rechazo', { body });
    assert.equal(error.medioNoDisponible, true);
    assert.match(error.userMessage, /Yape \(QR\).*Hotmart/);
  }
  for (const decline_code of ['insufficient_funds', 'expired_card', 'invalid_cvv', 'issuer_decline_operation']) {
    const error = new CulqiError('rechazo', { body: { type: 'operacion_denegada', code: 'DNGA0300', decline_code, user_message: 'Explicación del banco' } });
    assert.equal(error.medioNoDisponible, false);
    assert.equal(error.userMessage, 'Explicación del banco');
  }
  const extranjera = new CulqiError('rechazo', { body: { type: 'operacion_denegada', code: 'DNGA0330', decline_code: 'foreign_card_not_enabled' } });
  assert.equal(extranjera.medioNoDisponible, false);
  assert.equal(extranjera.userMessage, 'Tu tarjeta es del extranjero y este medio solo acepta tarjetas peruanas. Elige Hotmart o PayPal, que sí aceptan tarjetas internacionales.');
});
