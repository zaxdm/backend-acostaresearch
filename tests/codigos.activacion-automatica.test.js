'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const planes = [
  { id: 'metodo', code: 'METODO_9_SKILLS', productCode: 'METODO_9_SKILLS', kind: 'LICENSE', name: 'Método de tesis', priceCents: 15900, durationDays: 90 },
  { id: 'pareja', code: 'METODO_PAREJA', productCode: 'METODO_9_SKILLS', kind: 'LICENSE', pareja: true, name: 'Tesis en pareja', priceCents: 23900, durationDays: 90 },
  { id: 'huella', code: 'HUELLA_20', kind: 'HUELLA', name: 'Huella IA · 20 al día', words: 20, priceCents: 2000, durationDays: 30 },
  { id: 'epicuro', code: 'EPICURO_POWER', productCode: 'POWER', kind: 'EPICURO', name: 'Epicuro Power', priceCents: 8990, durationDays: 30 },
  { id: 'documento', code: 'PREPARAR_MENSUAL', kind: 'DOCUMENTO', name: 'Preparar documento', docsPorMes: 10, priceCents: 2900, durationDays: 30 },
];
let estado;
let usuarios;
let porReclamar;
let fallo;
const correos = [];
const errores = [];
const entregas = [];
const etiquetas = [];
const guia = [{ filename: 'guia-de-instalacion.pdf', content: Buffer.from('guia') }];

const prisma = {
  plan: {
    findFirst: async ({ where }) => where.id ? planes.find((p) => p.id === where.id) : planes.find((p) =>
      (where.kind?.in ? where.kind.in.includes(p.kind) : p.kind === where.kind) &&
      (where.code ? p.code === where.code : p.productCode === where.productCode) &&
      (p.kind !== 'LICENSE' || Boolean(p.pareja) === Boolean(where.pareja))) ?? null,
  },
  user: {
    findUnique: async ({ where }) => usuarios.find((u) => where.id ? u.id === where.id : u.email === where.email) ?? null,
  },
  activationCode: {
    createMany: async ({ data }) => { estado.codigos.push(...data.map((r) => ({ status: 'AVAILABLE', createdAt: new Date(), ...r }))); },
    findUnique: async ({ where }) => estado.codigos.find((r) => r.codeHash === where.codeHash || r.id === where.id) ?? null,
    findMany: async () => [],
  },
  license: {
    findFirst: async ({ where }) => estado.licencias.find((l) => l.userId === where.userId && l.productCode === where.productCode) ?? null,
    findMany: async () => [],
  },
  // Se usa el repositorio real: código, entrega y pago deben confirmarse juntos.
  $transaction: async (operacion) => {
    const antes = structuredClone(estado);
    try {
      return await operacion({
        activationCode: {
          updateMany: async ({ where, data }) => {
            const codigo = estado.codigos.find((r) => r.id === where.id && r.status === where.status);
            if (!codigo) return { count: 0 };
            Object.assign(codigo, data);
            return { count: 1 };
          },
        },
        license: {
          create: async ({ data }) => {
            if (fallo === 'entrega') throw new Error('Entrega fallida');
            const licencia = { id: 'lic-1', ...data };
            estado.licencias.push(licencia);
            return licencia;
          },
          update: async ({ where, data }) => {
            const licencia = estado.licencias.find((l) => l.id === where.id);
            Object.assign(licencia, data);
            return licencia;
          },
        },
        payment: {
          create: async ({ data }) => {
            if (fallo === 'pago') throw new Error('Pago fallido');
            estado.pagos.push(data);
          },
        },
      });
    } catch (error) {
      estado = antes;
      throw error;
    }
  },
};

sustituir('../src/lib/prisma', prisma);
sustituir('../src/config/logger', { info: () => {}, warn: () => {}, error: (...args) => errores.push(args) });
sustituir('../src/lib/mailer', { sendMail: async (correo) => { correos.push(correo); } });
sustituir('../src/lib/notify', { avisarAlAdmin: () => {} });
sustituir('../src/lib/guiaAdjunta', { guiaDeInstalacion: async () => guia });
sustituir('../src/modules/users/user.repository', {
  findByEmail: async (email) => usuarios.find((u) => u.email === email),
  findPorReclamar: async (email) => porReclamar.has(email) ? { id: 'u1' } : null,
});
sustituir('../src/shared/utils/paisDelCliente', { etiquetarCliente: async (...args) => etiquetas.push(args) });
sustituir('../src/modules/referidos/referidos.service', { premiarCompra: async () => {} });

const entregarPlan = async ({ userId, plan }) => {
  if (fallo === 'entrega') throw new Error('Entrega fallida');
  entregas.push({ userId, plan });
  const fila = { userId, planId: plan.id, topeDiario: plan.words, nivel: plan.productCode, expiresAt: new Date('2027-01-15'), renovada: false };
  estado.planes.push(fila);
  return fila;
};
sustituir('../src/modules/huella/huella.planes', { entregar: entregarPlan });
sustituir('../src/modules/acostaia/acostaia.planes', { entregar: entregarPlan });
sustituir('../src/modules/preparar/preparar.service', {
  prepararParaCompra: async ({ userId, plan }) => ({ data: { userId, planId: plan.id, docsPorMes: plan.docsPorMes, expiresAt: new Date('2027-01-15') } }),
});
sustituir('../src/modules/preparar/preparar.repository', {
  crearPack: async (data) => {
    if (fallo === 'entrega') throw new Error('Entrega fallida');
    const pack = { id: 'pack-1', ...data };
    estado.planes.push(pack);
    return pack;
  },
});

const servicio = require('../src/modules/licensing/license.service');
const base = { buyerEmail: 'ana@example.com', productCode: 'METODO_9_SKILLS', createdById: 'admin-1', paymentMethod: 'YAPE', paymentRef: 'OP-123', revisarBuzon: false, pais: 'PE' };
const esperarCorreos = () => new Promise((resolve) => setImmediate(resolve));
test.beforeEach(() => {
  estado = { codigos: [], licencias: [], planes: [], pagos: [] };
  usuarios = [{ id: 'u1', email: 'ana@example.com', firstName: 'Ana' }];
  porReclamar = new Set();
  fallo = null;
  for (const lista of [correos, errores, entregas, etiquetas]) lista.length = 0;
});

for (const plan of planes.filter((p) => !p.pareja)) {
  test(`con cuenta activa ${plan.kind}, canjea y apunta el pago sin mandar código`, async () => {
    const r = await servicio.generateCodes({ ...base, productCode: plan.code });
    await esperarCorreos();
    assert.equal(r.envios[0].activado, true);
    assert.equal(estado.codigos[0].status, 'REDEEMED');
    assert.equal(estado.codigos[0].redeemedById, 'u1');
    assert.equal(estado.pagos.length, 1);
    assert.equal(estado.pagos[0].planId, plan.id);
    assert.equal(estado.pagos[0].amountCents, plan.priceCents);
    assert.equal(estado.pagos[0].providerOrderId, r.ids[0]);
    assert.equal(estado.pagos[0].providerCaptureId, 'OP-123');
    assert.equal(estado.pagos[0].userId, 'u1');
    assert.deepEqual(etiquetas, [['u1', 'PE']]);
    assert.equal(correos.length, 1);
    assert.doesNotMatch(correos[0].text, /Activar mi acceso|ACR-/);
    if (plan.kind === 'LICENSE') {
      assert.equal(estado.licencias.length, 1);
      assert.equal(estado.pagos[0].licenseId, 'lic-1');
      assert.deepEqual(correos[0].attachments, guia);
      assert.match(correos[0].text, /Obtener mi URL/);
    } else {
      assert.equal(estado.planes[0].planId, plan.id);
      assert.equal(estado.licencias.length, 0);
      if (plan.kind === 'HUELLA') assert.equal(estado.planes[0].topeDiario, 20);
      if (plan.kind === 'DOCUMENTO') assert.equal(estado.pagos[0].docPackId, 'pack-1');
    }
  });
}

for (const tipo of ['sin cuenta', 'por reclamar']) {
  test(`${tipo}: deja AVAILABLE y manda el correo de código`, async () => {
    if (tipo === 'sin cuenta') usuarios = [];
    else porReclamar.add(base.buyerEmail);
    const r = await servicio.generateCodes(base);
    await esperarCorreos();
    assert.equal(r.envios[0].activado, false);
    assert.equal(estado.codigos[0].status, 'AVAILABLE');
    assert.equal(estado.pagos.length, 0);
    assert.equal(correos.length, 1);
    assert.ok(correos[0].text.includes(r.codes[0]));
    assert.match(correos[0].text, /Canjear/);
  });
}

for (const producto of ['METODO_9_SKILLS', 'HUELLA_20', 'PREPARAR_MENSUAL', 'EPICURO_POWER']) {
  for (const etapa of ['entrega', 'pago']) {
    test(`fallo de ${etapa} en ${producto}: revierte canje, entrega y pago; manda código`, async () => {
      fallo = etapa;
      const r = await servicio.generateCodes({ ...base, productCode: producto });
      await esperarCorreos();
      assert.equal(r.envios[0].activado, false);
      assert.equal(estado.codigos[0].status, 'AVAILABLE');
      assert.equal(estado.licencias.length + estado.planes.length + estado.pagos.length, 0);
      assert.equal(correos.length, 1);
      assert.ok(correos[0].text.includes(r.codes[0]));
      assert.equal(errores.length, 1);
    });
  }
}

test('varios compradores y cantidad > 1: solo activa el primero de quien tiene cuenta', async () => {
  const r = await servicio.generateCodes({ ...base, buyerEmails: ['ana@example.com', 'nuevo@example.com'], cantidad: 2 });
  await esperarCorreos();
  assert.deepEqual(r.envios.map((e) => e.activado), [true, false]);
  assert.deepEqual(estado.codigos.map((c) => c.status), ['REDEEMED', 'AVAILABLE', 'AVAILABLE', 'AVAILABLE']);
  assert.equal(correos.length, 3);
  const codigoAna = correos.find((c) => c.text.includes(r.codes[1]));
  assert.ok(codigoAna);
  assert.ok(!codigoAna.text.includes(r.codes[0]));
  assert.equal(estado.pagos.length, 1);
  // El adicional aún sirve en el canje manual (y renueva la licencia).
  await servicio.redeemCode({ userId: 'u1', code: r.codes[1] });
  assert.equal(estado.codigos[1].status, 'REDEEMED');
  assert.equal(estado.licencias.length, 1);
  assert.equal(estado.pagos.length, 2);
});

test('una renovación conserva licencia, URL y pareja y alarga el plazo pactado', async () => {
  const expiresAt = new Date(Date.now() + 10 * 86400000);
  estado.licencias.push({ id: 'original', userId: 'u1', productCode: base.productCode, pareja: true, expiresAt, tokenHash: 'mismo-token' });
  const r = await servicio.generateCodes({ ...base, esRenovacion: true, revisarRepetidos: true, durationDays: 15 });
  await esperarCorreos();
  assert.equal(r.envios[0].activado, true);
  assert.equal(estado.licencias.length, 1);
  assert.equal(estado.licencias[0].tokenHash, 'mismo-token');
  assert.equal(estado.licencias[0].pareja, true);
  assert.equal(estado.licencias[0].expiresAt.getTime(), expiresAt.getTime() + 15 * 86400000);
  assert.equal(estado.pagos[0].licenseId, 'original');
  assert.equal(correos.length, 1);
  assert.match(correos[0].subject, /renov/);
  assert.deepEqual(correos[0].attachments, guia);
});

test('una compra de tesis en pareja se activa con sus condiciones', async () => {
  const r = await servicio.generateCodes({ ...base, pareja: true });
  assert.equal(r.envios[0].activado, true);
  assert.equal(estado.licencias[0].pareja, true);
  assert.equal(estado.pagos[0].planId, 'pareja');
  assert.equal(estado.pagos[0].amountCents, 23900);
});

test('sin correo no activa ni manda correo; avisar:false sí activa a quien tiene cuenta', async () => {
  const sinCorreo = await servicio.generateCodes({ ...base, buyerEmail: null });
  assert.equal(sinCorreo.envios[0].activado, false);
  const automatico = await servicio.generateCodes({ ...base, avisar: false });
  await esperarCorreos();
  assert.equal(automatico.envios[0].activado, true);
  assert.equal(correos.length, 1, 'solo el aviso de entrega, sin correo de código');
});
