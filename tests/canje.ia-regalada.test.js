'use strict';

/**
 * El mes de IA que regala el Método también por código (17-dic-2026): el canje
 * de una licencia nueva de un producto con `incluyeEpicuro` entrega el plan de
 * Epicuro en la misma transacción y manda su correo. Renovar no regala, y un
 * producto sin el campo no regala nada. La regla de «primera compra» la fija
 * `acostaia.planes.test.js`; aquí se sustituye.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const PLAN = {
  id: 'plan-metodo',
  code: 'METODO_DE_TESIS',
  name: 'Método de tesis',
  priceCents: 15900,
  durationDays: 365,
  incluyeEpicuro: 'EPICURO_ESTANDAR',
};
const ESTANDAR = { code: 'EPICURO_ESTANDAR', kind: 'EPICURO', productCode: 'ESTANDAR', durationDays: 30 };

let plan = PLAN;
let vigente = null;
const correos = [];
const regalos = [];

sustituir('../src/lib/prisma', {
  plan: { findFirst: async ({ where }) => (where.kind === 'DOCUMENTO' || where.kind?.in ? null : plan) },
  user: { findUnique: async () => ({ email: 'ana@example.com', firstName: 'Ana' }) },
  license: { findFirst: async () => vigente },
});
sustituir('../src/lib/mailer', { sendMail: async (mensaje) => correos.push(mensaje.subject) });
sustituir('../src/lib/notify', { avisarAlAdmin: () => {} });
sustituir('../src/modules/acostaia/acostaia.planes', {
  esPlanDeEpicuro: (p) => p?.kind === 'EPICURO',
  regalar: async ({ userId, plan: p, productCode }) => {
    regalos.push({ userId, plan: p.code, productCode });
    return { nivel: p.productCode, expiresAt: new Date(Date.now() + 30 * 86_400_000) };
  },
});

const tx = { plan: { findUnique: async ({ where }) => (where.code === ESTANDAR.code ? ESTANDAR : null) } };
let registro = null;

sustituir('../src/modules/licensing/license.repository', {
  findCodeByHash: async () => registro,
  extend: async (id, cambios) => ({ id, status: 'ACTIVE', expiresAt: cambios.expiresAt }),
  async redeemCon({ entregar }) {
    return (await entregar(tx)).fila;
  },
  redeem: async ({ datosLicencia, regalo }) => {
    const regalado = regalo ? await regalo(tx) : null;
    const license = { id: 'lic-nueva', ...datosLicencia };
    return regalado ? { ...license, regalo: regalado } : license;
  },
});
sustituir('../src/modules/referidos/referidos.service', { premiarCompra: () => {} });

const licenseService = require('../src/modules/licensing/license.service');

function empezar() {
  registro = {
    id: 'codigo-1',
    productCode: 'METODO_DE_TESIS',
    status: 'AVAILABLE',
    paymentMethod: 'YAPE',
    paymentRef: 'OP-1',
    amountCents: 15900,
    durationDays: null,
    expiresAt: null,
    createdById: 'admin-1',
    createdAt: new Date(),
  };
  plan = PLAN;
  vigente = null;
  correos.length = 0;
  regalos.length = 0;
}

const canjear = () => licenseService.redeemCode({ userId: 'u1', code: 'acr-aaaa-bbbb-cccc' });
const esperarCorreos = () => new Promise((r) => setTimeout(r, 20));

test('canjear el Método por primera vez regala el mes de IA Estándar, con su correo', async () => {
  empezar();
  const resultado = await canjear();

  assert.equal(resultado.license.id, 'lic-nueva');
  assert.equal(resultado.license.regalo, undefined, 'el regalo no se cuela en la licencia');
  assert.deepEqual(regalos, [{ userId: 'u1', plan: 'EPICURO_ESTANDAR', productCode: 'METODO_DE_TESIS' }]);
  await esperarCorreos();
  assert.ok(correos.some((s) => /Epicuro/.test(s)), 'sale el correo de Epicuro');
});

test('renovar por código no regala otro mes', async () => {
  empezar();
  vigente = { id: 'lic-1', expiresAt: new Date(Date.now() + 10 * 86_400_000) };
  const resultado = await canjear();

  assert.equal(resultado.renovada, true);
  assert.equal(regalos.length, 0);
  await esperarCorreos();
  assert.ok(!correos.some((s) => /Epicuro/.test(s)));
});

test('un producto sin IA incluida no regala nada', async () => {
  empezar();
  plan = { ...PLAN, incluyeEpicuro: null };
  await canjear();

  assert.equal(regalos.length, 0);
  await esperarCorreos();
  assert.ok(!correos.some((s) => /Epicuro/.test(s)));
});
