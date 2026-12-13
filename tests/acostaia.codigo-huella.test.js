'use strict';

/**
 * Códigos de Huella IA pedidos desde el panel de Epicuro (11-dic-2026): es el
 * mismo código de cortesía que crea /admin, del plan de Huella a la venta, con
 * la nota de quién lo pidió y sin venderle a alguien lo que ya tiene.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

let planHuella = { code: 'HUELLA_20', name: 'Huella IA · 20 al día' };
let adminDeAqui = { id: 'admin-1', role: 'ADMIN' };
sustituir('../src/lib/prisma', {
  plan: { findFirst: async ({ where }) => (where.kind === 'HUELLA' ? planHuella : null) },
  user: { findUnique: async () => adminDeAqui },
});

const pedidos = [];
sustituir('../src/modules/licensing/license.service', {
  generateCodes: async (datos) => {
    pedidos.push(datos);
    return { codes: ['ACR-AAAA-BBBB-CCCC'], enviadoA: datos.buyerEmail, envios: [{ activado }] };
  },
});

const acostaiaCompras = require('../src/modules/acostaia/acostaia.compras');
let activado = false;

test('crea un código de cortesía del plan de Huella, con la nota de quién lo pidió', async () => {
  pedidos.length = 0;
  const r = await acostaiaCompras.codigoHuella({ email: 'leydi@gmail.com', nota: 'regalo', creadoPor: 'jefe@acosta.pe' });
  assert.deepEqual(r, { codigo: 'ACR-AAAA-BBBB-CCCC', plan: 'Huella IA · 20 al día', enviadoA: 'leydi@gmail.com', activado: false });
  assert.equal(pedidos[0].productCode, 'HUELLA_20');
  assert.equal(pedidos[0].paymentMethod, 'CORTESIA');
  assert.equal(pedidos[0].revisarRepetidos, true);
  assert.equal(pedidos[0].createdById, 'admin-1');
  assert.equal(pedidos[0].note, 'regalo · desde Epicuro (jefe@acosta.pe)');
});

test('sin correo devuelve el código para mandarlo a mano; sin admin aquí, sin autor', async () => {
  pedidos.length = 0;
  adminDeAqui = null;
  const r = await acostaiaCompras.codigoHuella({ creadoPor: 'otro@acosta.pe' });
  assert.equal(r.enviadoA, null);
  assert.equal(pedidos[0].buyerEmail, null);
  assert.equal(pedidos[0].createdById, null);
  adminDeAqui = { id: 'admin-1', role: 'ADMIN' };
});

test('sin plan de Huella a la venta, lo dice', async () => {
  planHuella = null;
  await assert.rejects(acostaiaCompras.codigoHuella({ creadoPor: 'jefe@acosta.pe' }), /Huella IA/);
  planHuella = { code: 'HUELLA_20', name: 'Huella IA · 20 al día' };
});

test('devuelve a Epicuro que Huella ya quedó activo en la cuenta', async () => {
  activado = true;
  const r = await acostaiaCompras.codigoHuella({ email: 'ana@gmail.com', creadoPor: 'jefe@acosta.pe' });
  assert.equal(r.activado, true);
  activado = false;
});
