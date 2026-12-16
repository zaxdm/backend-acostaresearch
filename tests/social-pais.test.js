'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { paisDelContacto } = require('../src/modules/social-bot/social.pais');

for (const [contacto, nombre, peru] of [
  ['PE.1349120865530274191', 'Perú', true],
  ['BO.1349120865530274191', 'Bolivia', false],
  ['EC.12345', 'Ecuador', false], ['CO.12345', 'Colombia', false],
  ['MX.12345', 'México', false], ['CL.12345', 'Chile', false], ['AR.12345', 'Argentina', false],
  ['ZZ.51999999999', 'otro país', false],
  ['PE.ENT.12345', 'Perú', true],
  ['+51 999 999 999', 'Perú', true], ['51999999999', 'Perú', true],
  ['+44 7700 900123', 'otro país', false],
]) {
  test(`país de WhatsApp: ${contacto} → ${nombre}`, () => {
    assert.deepEqual(paisDelContacto({ canal: 'whatsapp', contacto }), { nombre, peru });
  });
}

test('identificadores raros o incompletos no se convierten en teléfonos extranjeros', () => {
  for (const contacto of ['@usuario_123456789', 'usuario51999999999', 'abc123456789', '51/999999999', '51.999999999', 'PE.', '5199', '123456789012345678901', '', null]) {
    assert.equal(paisDelContacto({ canal: 'whatsapp', contacto }), null, String(contacto));
  }
  assert.equal(paisDelContacto({ canal: 'instagram', contacto: 'PE.12345' }), null);
  assert.equal(paisDelContacto(), null);
});
