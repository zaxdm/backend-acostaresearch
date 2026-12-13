'use strict';

/**
 * Generar un código para alguien que ya tiene el producto (7-dic-2026).
 *
 * Lo que se prueba: que el panel no genera otro código si el correo ya tiene un
 * código del mismo producto sin canjear, ni si ya tiene la licencia salvo que
 * se marque «Es renovación»; que el sorteo (sin `revisarRepetidos`) no cambia;
 * y que un correo sin nada pasa. La base y el correo se sustituyen.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const PLAN = {
  id: 'plan-metodo',
  code: 'METODO_9_SKILLS',
  name: 'Método de tesis · 9 capítulos',
  priceCents: 15900,
  durationDays: 90,
};

let pendientes = [];
let licencias = [];
const creados = [];

sustituir('../src/lib/prisma', {
  plan: { findFirst: async ({ where }) => (where.kind === 'DOCUMENTO' ? null : PLAN) },
  activationCode: { findMany: async () => pendientes },
  license: { findMany: async () => licencias },
  user: { findUnique: async () => null },
});
sustituir('../src/lib/mailer', { sendMail: async () => {} });
sustituir('../src/lib/notify', { avisarAlAdmin: () => {} });
sustituir('../src/modules/licensing/license.repository', {
  createCodes: async (filas) => {
    creados.push(...filas);
  },
});

const licenseService = require('../src/modules/licensing/license.service');

const BASE = {
  productCode: 'METODO_9_SKILLS',
  buyerEmail: 'ana@gmail.com',
  createdById: 'admin-1',
  paymentMethod: 'CORTESIA',
  revisarBuzon: false,
  avisar: false,
};

function empezar() {
  pendientes = [];
  licencias = [];
  creados.length = 0;
}

async function detallesDelRechazo(promesa) {
  try {
    await promesa;
  } catch (error) {
    return error.details;
  }
  assert.fail('Tenía que rechazarse');
}

test('un código sin canjear del mismo producto bloquea, aunque sea renovación', async () => {
  empezar();
  pendientes = [{ buyerEmail: 'ana@gmail.com', hint: 'J3J3' }];

  const detalles = await detallesDelRechazo(
    licenseService.generateCodes({ ...BASE, revisarRepetidos: true, esRenovacion: true }),
  );
  assert.equal(detalles.length, 1);
  assert.match(detalles[0].message, /sin canjear \(…J3J3\)/);
  assert.equal(creados.length, 0);
});

test('con la licencia ya canjeada bloquea y ofrece la renovación', async () => {
  empezar();
  licencias = [{ expiresAt: new Date('2027-02-16T12:00:00Z'), user: { email: 'Ana@Gmail.com' } }];

  const detalles = await detallesDelRechazo(
    licenseService.generateCodes({ ...BASE, revisarRepetidos: true }),
  );
  assert.equal(detalles[0].field, 'body.esRenovacion');
  assert.match(detalles[0].message, /ya tiene este acceso \(vence el/);
  assert.equal(creados.length, 0);
});

test('marcada como renovación, la licencia no estorba', async () => {
  empezar();
  licencias = [{ expiresAt: null, user: { email: 'ana@gmail.com' } }];

  const r = await licenseService.generateCodes({ ...BASE, revisarRepetidos: true, esRenovacion: true });
  assert.equal(r.codes.length, 1);
});

test('sin revisarRepetidos (el sorteo) se genera como siempre', async () => {
  empezar();
  pendientes = [{ buyerEmail: 'ana@gmail.com', hint: 'J3J3' }];
  licencias = [{ expiresAt: null, user: { email: 'ana@gmail.com' } }];

  const r = await licenseService.generateCodes(BASE);
  assert.equal(r.codes.length, 1);
});

test('en una lista solo se señalan los que ya lo tienen', async () => {
  empezar();
  licencias = [{ expiresAt: new Date('2020-01-01'), user: { email: 'luis@gmail.com' } }];

  const detalles = await detallesDelRechazo(
    licenseService.generateCodes({
      ...BASE,
      buyerEmail: undefined,
      buyerEmails: ['ana@gmail.com', 'luis@gmail.com'],
      revisarRepetidos: true,
    }),
  );
  assert.equal(detalles.length, 1);
  assert.match(detalles[0].message, /^luis@gmail\.com ya tiene este acceso \(venció el/);
});
