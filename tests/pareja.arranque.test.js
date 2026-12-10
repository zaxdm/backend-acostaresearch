'use strict';

/**
 * «Para empezar» del panel en una tesis en pareja (10-dic-2026).
 *
 * El acceso del compañero cuelga del titular (`userId` del titular), así que
 * buscando solo por `userId` el compañero salía «sin acceso activo» y el panel
 * le mandaba a comprar. Y al titular no se le cuentan las consultas del
 * compañero como si él ya hubiera conectado el conector.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const licencias = [];

function cumple(fila, where) {
  return Object.entries(where).every(([campo, cond]) => {
    if (campo === 'OR') return cond.some((w) => cumple(fila, w));
    return (fila[campo] ?? null) === cond;
  });
}

sustituir('../src/lib/prisma', {
  user: { findUnique: async () => ({ emailVerifiedAt: new Date(), googleId: null }) },
  license: {
    findMany: async ({ where }) => licencias.filter((l) => cumple(l, where)),
  },
  licenseUsage: { groupBy: async () => [] },
});

const licenseService = require('../src/modules/licensing/license.service');

function preparar({ llamadasDelCompanero = 0 } = {}) {
  licencias.length = 0;
  licencias.push(
    { id: 'lic-ana', userId: 'u-ana', parejaDeId: null, parejaUserId: null, status: 'ACTIVE', expiresAt: null, callsTotal: 0 },
    {
      id: 'lic-luis',
      userId: 'u-ana',
      parejaDeId: 'lic-ana',
      parejaUserId: 'u-luis',
      status: 'ACTIVE',
      expiresAt: null,
      callsTotal: llamadasDelCompanero,
    },
  );
}

test('el compañero tiene acceso activo aunque su licencia cuelgue del titular', async () => {
  preparar();
  const progreso = await licenseService.progresoDeArranque('u-luis');
  assert.equal(progreso.acceso, true);
});

test('las consultas del compañero no cuentan como «conectado» del titular', async () => {
  preparar({ llamadasDelCompanero: 5 });
  const titular = await licenseService.progresoDeArranque('u-ana');
  assert.equal(titular.acceso, true);
  assert.equal(titular.conectado, false);

  const companero = await licenseService.progresoDeArranque('u-luis');
  assert.equal(companero.conectado, true);
});

test('quien no tiene nada sigue sin acceso', async () => {
  preparar();
  const progreso = await licenseService.progresoDeArranque('u-rosa');
  assert.equal(progreso.acceso, false);
});
