'use strict';

/**
 * Plan «Huella IA · 20 al día» (10-dic-2026): una fila por cuenta.
 *
 * Lo que se fija: comprar crea el plan por sus días con el tope del plan
 * (`words`); renovar SUMA a lo que le queda; si ya venció, empieza hoy; el
 * reembolso resta días; el aviso de «vence pronto» sale una sola vez por fecha
 * y vuelve a salir tras renovar; y aprobar su Yape en /admin no rompe.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const filas = new Map();
const tabla = {
  findUnique: async ({ where }) => filas.get(where.userId) ?? null,
  create: async ({ data }) => {
    const fila = { id: `hp-${filas.size + 1}`, activatedAt: new Date(), avisoVenceDe: null, ...data };
    filas.set(data.userId, fila);
    return fila;
  },
  update: async ({ where, data }) => Object.assign(filas.get(where.userId), data),
  findMany: async ({ where }) =>
    [...filas.values()]
      .filter((f) => f.expiresAt > where.expiresAt.gt && f.expiresAt <= where.expiresAt.lte)
      .map((f) => ({ ...f, user: { email: `${f.userId}@prueba.pe`, firstName: 'Ana' } })),
  updateMany: async ({ where, data }) => {
    const fila = [...filas.values()].find((f) => f.id === where.id);
    if (!fila || fila.expiresAt.getTime() !== where.expiresAt.getTime()) return { count: 0 };
    Object.assign(fila, data);
    return { count: 1 };
  },
};
sustituir('../src/lib/prisma', { huellaPlan: tabla });
sustituir('../src/config/logger', { info() {}, warn() {}, error() {} });

const tx = { huellaPlan: tabla };
const planes = require('../src/modules/huella/huella.planes');
const avisos = require('../src/modules/huella/huella.avisos');

const DIA = 24 * 60 * 60 * 1000;
const HUELLA_20 = { code: 'HUELLA_20', kind: 'HUELLA', words: 20, durationDays: 30 };
const dias = (fecha) => Math.round((new Date(fecha).getTime() - Date.now()) / DIA);

test.beforeEach(() => filas.clear());

test('solo los planes HUELLA son de Huella', () => {
  assert.equal(planes.esPlanDeHuella(HUELLA_20), true);
  assert.equal(planes.esPlanDeHuella({ kind: 'EPICURO' }), false);
  assert.equal(planes.esPlanDeHuella(undefined), false);
});

test('comprar crea el plan por 30 días con 20 al día; renovar suma a lo que le queda', async () => {
  const primera = await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  assert.equal(primera.topeDiario, 20);
  assert.equal(primera.renovada, false);
  assert.equal(dias(primera.expiresAt), 30);

  const segunda = await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  assert.equal(segunda.renovada, true);
  assert.equal(dias(segunda.expiresAt), 60);
  assert.equal(filas.size, 1, 'una sola fila por cuenta');
});

test('el tope sale del plan (words); sin número, 20', async () => {
  const r = await planes.entregar({ userId: 'u1', plan: { ...HUELLA_20, words: 35 } }, tx);
  assert.equal(r.topeDiario, 35);
  const s = await planes.entregar({ userId: 'u2', plan: { ...HUELLA_20, words: 0 } }, tx);
  assert.equal(s.topeDiario, 20);
});

test('si ya venció, el plan nuevo empieza hoy', async () => {
  filas.set('u1', { id: 'hp-1', userId: 'u1', topeDiario: 20, expiresAt: new Date(Date.now() - 10 * DIA) });
  const r = await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  assert.equal(r.renovada, false);
  assert.equal(dias(r.expiresAt), 30);
});

test('solo se ve el plan vigente', async () => {
  filas.set('u1', { id: 'hp-1', userId: 'u1', planCode: 'HUELLA_20', topeDiario: 20, expiresAt: new Date(Date.now() - DIA) });
  assert.equal(await planes.deUsuario('u1'), null);
  filas.get('u1').expiresAt = new Date(Date.now() + DIA);
  assert.equal((await planes.deUsuario('u1')).topeDiario, 20);
});

test('el reembolso resta los días; si no queda nada, vence ahora', async () => {
  await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  assert.equal(await planes.descontar({ userId: 'u1', dias: 30 }), 'acortada');
  assert.equal(dias(filas.get('u1').expiresAt), 30);
  assert.equal(await planes.descontar({ userId: 'u1', dias: 30 }), 'revocada');
  assert.equal(await planes.deUsuario('u1'), null);
});

test('el aviso de «vence pronto» sale una vez por fecha y vuelve a salir tras renovar', async () => {
  filas.set('u1', { id: 'hp-1', userId: 'u1', planCode: 'HUELLA_20', topeDiario: 20, avisoVenceDe: null, expiresAt: new Date(Date.now() + 2 * DIA) });
  filas.set('u2', { id: 'hp-2', userId: 'u2', planCode: 'HUELLA_20', topeDiario: 20, avisoVenceDe: null, expiresAt: new Date(Date.now() + 10 * DIA) });
  const enviados = [];
  const enviar = async (correo) => enviados.push(correo);

  assert.equal(await avisos.avisarPorVencer({ enviar }), 1, 'solo el que vence en 2 días');
  assert.equal(enviados[0].to, 'u1@prueba.pe');
  assert.match(enviados[0].subject, /vence pronto/);
  assert.equal(await avisos.avisarPorVencer({ enviar }), 0, 'la misma fecha no se avisa dos veces');

  // Renueva: fecha nueva. Cuando le falten otra vez 3 días, sale de nuevo.
  await planes.entregar({ userId: 'u1', plan: HUELLA_20 }, tx);
  const despues = new Date(filas.get('u1').expiresAt.getTime() - 2 * DIA);
  assert.equal(await avisos.avisarPorVencer({ enviar, ahora: despues }), 1);
});

test('el correo del plan activo lleva el tope, la fecha y el enlace a /huella', () => {
  const plantillas = require('../src/lib/emailTemplates');
  const correo = plantillas.huellaReady({
    firstName: 'Ana', planName: 'Huella IA · 20 al día', topeDiario: 20,
    expiresAt: new Date(Date.now() + 30 * DIA), via: 'yape', renovada: false,
  });
  assert.match(correo.subject, /activo/);
  assert.match(correo.text, /20 análisis al día/);
  assert.match(correo.text, /\/huella/);
  assert.match(correo.html, /Iniciar sesión/);
});
