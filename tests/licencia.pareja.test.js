'use strict';

/**
 * Tesis en pareja (10-dic-2026): el titular añade a su compañero por correo y
 * los dos trabajan en la misma tesis, cada uno con su URL.
 *
 * Lo que no puede fallar:
 *   · el acceso del compañero cuelga del titular (`userId` del titular,
 *     `parejaDeId` su licencia), que es lo que hace que Claude vea la misma tesis;
 *   · si el correo aún no tiene cuenta, el acceso se crea UNA vez al entrar;
 *   · el compañero se cambia una sola vez sin el administrador;
 *   · nadie se pone de compañero a sí mismo ni a quien ya tiene el método.
 *
 * La base es de mentira, en memoria, y el correo se recoge en una lista.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

// ── Una base mínima en memoria ──────────────────────────────────────────────

const db = { licenses: [], users: [] };
let secuencia = 0;

function cumple(fila, where = {}) {
  return Object.entries(where).every(([campo, cond]) => {
    if (campo === 'OR') return cond.some((w) => cumple(fila, w));
    if (campo === 'NOT') return !cumple(fila, cond);
    if (campo === 'parejaDe') {
      const titular = db.licenses.find((l) => l.id === fila.parejaDeId);
      return Boolean(titular) && cumple(titular, cond);
    }
    const valor = fila[campo] ?? null;
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('not' in cond) return valor !== cond.not;
      if ('gt' in cond) return valor !== null && valor > cond.gt;
      if ('in' in cond) return cond.in.includes(valor);
    }
    return valor === cond;
  });
}

function conRelaciones(fila, select) {
  if (!select) return { ...fila };
  const salida = {};
  for (const [campo, sub] of Object.entries(select)) {
    if (campo === 'user') salida.user = db.users.find((u) => u.id === fila.userId) ?? null;
    else if (campo === 'companero') salida.companero = db.users.find((u) => u.id === fila.parejaUserId) ?? null;
    else if (campo === 'parejaDe') {
      const titular = db.licenses.find((l) => l.id === fila.parejaDeId);
      salida.parejaDe = titular ? { ...titular, counter: null } : null;
    } else if (sub) salida[campo] = fila[campo] ?? null;
  }
  return salida;
}

const NUEVA = {
  status: 'ACTIVE',
  expiresAt: null,
  pareja: false,
  parejaCorreo: null,
  parejaCambios: 0,
  parejaDeId: null,
  parejaUserId: null,
  acostaiaDeId: null,
  delivery: 'EXECUTED',
};

const license = {
  findFirst: async ({ where, select }) => {
    const fila = db.licenses.find((l) => cumple(l, where));
    return fila ? conRelaciones(fila, select) : null;
  },
  findUnique: async ({ where, select }) => {
    const fila = db.licenses.find((l) => l.id === where.id);
    return fila ? conRelaciones(fila, select) : null;
  },
  findMany: async ({ where, select }) =>
    db.licenses.filter((l) => cumple(l, where)).map((l) => conRelaciones(l, select)),
  create: async ({ data }) => {
    const fila = { ...NUEVA, id: `lic-${++secuencia}`, createdAt: new Date(), ...data };
    db.licenses.push(fila);
    return { id: fila.id };
  },
  update: async ({ where, data }) => {
    const fila = db.licenses.find((l) => l.id === where.id);
    for (const [campo, valor] of Object.entries(data)) {
      fila[campo] = valor?.increment ? fila[campo] + valor.increment : valor;
    }
    return fila;
  },
  updateMany: async ({ where, data }) => {
    const filas = db.licenses.filter((l) => cumple(l, where));
    for (const fila of filas) Object.assign(fila, data);
    return { count: filas.length };
  },
};

const prisma = {
  license,
  user: { findUnique: async ({ where }) => db.users.find((u) => u.id === where.id || u.email === where.email) ?? null },
  $transaction: async (fn) => fn(prisma),
};

const correos = [];
sustituir('../src/lib/prisma', prisma);
sustituir('../src/lib/mailer', {
  sendMail: async (mensaje) => {
    correos.push(mensaje);
    return { messageId: 'x' };
  },
});

const pareja = require('../src/modules/licensing/license.pareja');
const { claveDelCupo } = require('../src/modules/licensing/license.limits');

const PRODUCTO = 'METODO_DE_TESIS_HUMANIZADOR';

function preparar() {
  db.licenses.length = 0;
  db.users.length = 0;
  correos.length = 0;
  db.users.push(
    { id: 'u-ana', email: 'ana@example.com', firstName: 'Ana', lastName: 'Quispe', status: 'ACTIVE' },
    { id: 'u-luis', email: 'luis@example.com', firstName: 'Luis', lastName: 'Ramos', status: 'ACTIVE' },
    { id: 'u-rosa', email: 'rosa@example.com', firstName: 'Rosa', lastName: 'Díaz', status: 'ACTIVE' },
  );
  db.licenses.push({ ...NUEVA, id: 'lic-ana', userId: 'u-ana', productCode: PRODUCTO, pareja: true, createdAt: new Date() });
}

const accesosDe = (titularId) => db.licenses.filter((l) => l.parejaDeId === titularId);

test('con cuenta: el acceso del compañero cuelga del titular y ve su misma tesis', async () => {
  preparar();
  const estado = await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'Luis@Example.com ' });

  const [acceso] = accesosDe('lic-ana');
  assert.equal(acceso.userId, 'u-ana', 'la licencia es del titular: así el conector abre su tesis');
  assert.equal(acceso.parejaUserId, 'u-luis');
  assert.equal(acceso.productCode, PRODUCTO);
  assert.ok(acceso.tokenHash && acceso.tokenHint, 'tiene su propia URL');
  assert.equal(estado.companero.email, 'luis@example.com');
  assert.equal(estado.pendiente, null);
  assert.equal(correos.length, 1);
  assert.equal(correos[0].to, 'luis@example.com');
  assert.match(correos[0].subject, /Ana Quispe te añadió a su tesis en pareja/);
});

test('sin cuenta: queda invitado y el acceso se crea una sola vez al entrar', async () => {
  preparar();
  const estado = await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'nuevo@example.com' });
  assert.equal(estado.companero, null);
  assert.equal(estado.pendiente, 'nuevo@example.com');
  assert.equal(accesosDe('lic-ana').length, 0);
  assert.match(correos[0].text, /Crea tu cuenta/);

  db.users.push({ id: 'u-nuevo', email: 'nuevo@example.com', status: 'ACTIVE' });
  const [primera, segunda] = await Promise.all([
    pareja.reclamarPendientes('u-nuevo'),
    pareja.reclamarPendientes('u-nuevo'),
  ]);
  assert.equal(primera.length + segunda.length, 1, 'dos peticiones a la vez no crean dos accesos');
  assert.equal(accesosDe('lic-ana').length, 1);
  assert.equal(db.licenses.find((l) => l.id === 'lic-ana').parejaCorreo, null);
});

test('el compañero se cambia una vez; la segunda, solo el administrador', async () => {
  preparar();
  await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' });
  const tras = await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'rosa@example.com' });

  assert.equal(tras.companero.email, 'rosa@example.com');
  assert.equal(tras.puedeCambiar, false);
  const deLuis = accesosDe('lic-ana').find((l) => l.parejaUserId === 'u-luis');
  assert.equal(deLuis.status, 'REVOKED', 'al cambiarlo, la URL del anterior deja de servir');

  await assert.rejects(
    pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' }),
    /Ya cambiaste de compañero una vez/,
  );

  await pareja.anadirCompanero({ licenseId: 'lic-ana', email: 'luis@example.com', esAdmin: true });
  assert.equal(db.licenses.find((l) => l.id === 'lic-ana').parejaCambios, 1, 'el administrador no gasta el cambio');
});

test('repetir el mismo correo no gasta el cambio ni crea otro acceso', async () => {
  preparar();
  await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' });
  await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' });
  assert.equal(accesosDe('lic-ana').length, 1);
  assert.equal(db.licenses.find((l) => l.id === 'lic-ana').parejaCambios, 0);
});

test('no vale el propio correo, ni quien ya tiene el método, ni una licencia individual', async () => {
  preparar();
  await assert.rejects(
    pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'ana@example.com' }),
    /tu propio correo/,
  );

  db.licenses.push({ ...NUEVA, id: 'lic-rosa', userId: 'u-rosa', productCode: PRODUCTO, createdAt: new Date() });
  await assert.rejects(
    pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'rosa@example.com' }),
    /ya tiene su propio método/,
  );

  await assert.rejects(
    pareja.anadirCompanero({ licenseId: 'lic-rosa', userId: 'u-rosa', email: 'luis@example.com' }),
    /no es de tesis en pareja/,
  );

  await assert.rejects(
    pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-luis', email: 'rosa@example.com' }),
    /No encontramos esa licencia/,
    'solo el titular añade compañero',
  );
});

test('apagar la pareja corta el acceso del compañero', async () => {
  preparar();
  await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' });
  await pareja.setPareja({ id: 'lic-ana', activar: false });
  assert.equal(accesosDe('lic-ana')[0].status, 'REVOKED');
  assert.equal(db.licenses.find((l) => l.id === 'lic-ana').pareja, false);
});

test('la web del compañero apunta a la tesis del titular mientras la de él valga', async () => {
  preparar();
  await pareja.anadirCompanero({ licenseId: 'lic-ana', userId: 'u-ana', email: 'luis@example.com' });
  assert.equal((await pareja.titularesDe('u-luis')).get(PRODUCTO), 'u-ana');

  db.licenses.find((l) => l.id === 'lic-ana').expiresAt = new Date(Date.now() - 1000);
  assert.equal((await pareja.titularesDe('u-luis')).size, 0, 'caducada la del titular, ya no');
});

test('los dos gastan del mismo cupo: el del titular', () => {
  assert.equal(claveDelCupo({ id: 'lic-luis', parejaDeId: 'lic-ana', acostaiaDeId: null }), 'lic-ana');
  assert.equal(claveDelCupo({ id: 'lic-ana', parejaDeId: null, acostaiaDeId: null }), 'lic-ana');
});
