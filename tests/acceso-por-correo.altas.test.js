'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
let usuario;
let pendiente;
let enTransaccion = false;
let fallo = false;
let reclamable = false;
const activaciones = [];
const errores = [];
const crear = async ({ data }) => (usuario = { id: 'u1', status: 'ACTIVE', role: 'USER', ...data });
const actualizar = async ({ data }) => Object.assign(usuario, data);
sustituir('../src/lib/prisma', {
  user: {
    create: crear,
    update: actualizar,
    findUnique: async ({ where }) => usuario && (where.email ? where.email === usuario.email : where.id ? where.id === usuario.id : where.googleId === usuario.googleId) ? { ...usuario } : null,
    findFirst: async () => reclamable ? { ...usuario } : null,
  },
  pendingRegistration: { findUnique: async () => pendiente },
  $transaction: async (trabajo) => {
    enTransaccion = true;
    try {
      return await trabajo({ user: { create: crear, update: actualizar }, pendingRegistration: { delete: async () => { pendiente = null; } } });
    } finally { enTransaccion = false; }
  },
});
sustituir('../src/config/logger', { info() {}, warn() {}, error: (...args) => errores.push(args) });
sustituir('../src/modules/licensing/license.service', {
  activarPorCorreo: async (datos) => {
    assert.equal(enTransaccion, false, 'el canje debe ocurrir después de confirmar el alta');
    activaciones.push(datos);
    if (fallo) throw new Error('Base no disponible');
  },
});
sustituir('../src/modules/auth/google.verifier', { verificar: async () => ({ email: 'ana@example.com', googleId: 'g1', firstName: 'Ana', lastName: 'Paz' }) });
sustituir('../src/modules/auth/token.repository', { createRefreshToken: async () => {} });
sustituir('../src/modules/billing/billing.service', { grantTrial: async () => {} });
sustituir('../src/shared/utils/password', { verifyPassword: async () => true });
sustituir('../src/lib/mailer', { sendMail: async () => {} });
const { hashToken } = require('../src/shared/utils/tokens');
const repositorio = require('../src/modules/users/user.repository');
const auth = require('../src/modules/auth/auth.service');

test.beforeEach(() => {
  usuario = null;
  pendiente = { id: 'p1', email: 'ana@example.com', passwordHash: 'hash', codeHash: hashToken('123456'), attempts: 0, expiresAt: new Date(Date.now() + 60000) };
  fallo = false;
  reclamable = false;
  activaciones.length = 0;
  errores.length = 0;
});

for (const falla of [false, true]) {
  test(`registro confirmado: activa fuera de la transacción; fallo de canje=${falla}`, async () => {
    fallo = falla;
    const user = await auth.verifyEmail({ email: 'ana@example.com', code: '123456', password: 'clave' });
    assert.equal(user.id, 'u1');
    assert.equal(pendiente, null);
    assert.deepEqual(activaciones, [{ userId: 'u1', email: 'ana@example.com' }]);
    assert.equal(errores.length, falla ? 1 : 0);
  });

  test(`Google crea cuenta y abre sesión aunque falle la activación=${falla}`, async () => {
    fallo = falla;
    const r = await auth.loginWithGoogle('token', {});
    assert.equal(r.user.email, 'ana@example.com');
    assert.ok(r.accessToken);
    assert.equal(activaciones.length, 1);
    assert.equal(errores.length, falla ? 1 : 0);
  });
}

test('al reclamar el alta pendiente de Hotmart activa sobre la misma cuenta', async () => {
  usuario = { id: 'u1', email: 'ana@example.com' };
  reclamable = true;
  await auth.verifyEmail({ email: usuario.email, code: '123456', password: 'clave' });
  assert.equal(activaciones.length, 1);
  assert.equal(usuario.id, 'u1');
});

test('Google completa una cuenta por reclamar y activa; el siguiente login no renueva', async () => {
  usuario = { id: 'u1', email: 'ana@example.com', emailVerifiedAt: null };
  await auth.loginWithGoogle('token', {});
  await auth.loginWithGoogle('token', {});
  assert.equal(activaciones.length, 1);
});

test('el repositorio cubre altas reales de administradores y excluye espejos, invitados y cuentas por reclamar', async () => {
  await repositorio.create({ email: ' ANA@EXAMPLE.COM ', passwordHash: 'hash' });
  assert.equal(activaciones[0].email, 'ana@example.com');
  await repositorio.create({ email: 'espejo@acostaia.invalid', emailVerifiedAt: new Date() });
  await repositorio.create({ email: 'invitado@example.com', trialLinkId: 't1', passwordHash: 'hash' });
  await repositorio.create({ email: 'hotmart@example.com' });
  await repositorio.create({ email: 'legacy@example.com', passwordHash: 'hash' }, { activarCompras: false });
  assert.equal(activaciones.length, 1);
});

test('correo obligatorio en ventas del panel: individual y lista; normaliza y conserva el resto', () => {
  const { generateCodesSchema } = require('../src/modules/licensing/license.schema');
  for (const datos of [{}, { buyerEmail: '' }, { buyerEmail: '   ' }, { buyerEmails: [] }, { buyerEmails: [''] }]) {
    assert.equal(generateCodesSchema.safeParse(datos).success, false);
  }
  const r = generateCodesSchema.parse({ buyerEmail: ' ANA@GMAIL.COM ', cantidad: 2, pareja: true, esRenovacion: true, paymentMethod: 'YAPE', importe: 150 });
  assert.equal(r.buyerEmail, 'ana@gmail.com');
  assert.equal(r.cantidad, 2);
  assert.equal(r.importe, 150);
  assert.equal(r.pareja, true);
  assert.equal(r.esRenovacion, true);
  assert.deepEqual(generateCodesSchema.parse({ buyerEmails: [' ANA@GMAIL.COM ', 'luis@gmail.com'] }).buyerEmails, ['ana@gmail.com', 'luis@gmail.com']);
});
