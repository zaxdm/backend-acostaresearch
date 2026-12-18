'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
let base;
const rutaEnv = require.resolve('../src/config/env');
require.cache[rutaEnv] = { id: rutaEnv, filename: rutaEnv, loaded: true, exports: { get capitulosDir() { return base; } } };
const almacen = require('../src/modules/projects/project.storage');

test.before(async () => { base = await fs.mkdtemp(path.join(__dirname, '.historial-ia-')); });
test.after(async () => { await fs.rm(base, { recursive: true, force: true }); });

test('datos viejos sin historial ni estado siguen leyendo; conserva diez reportes completos por proyecto', async () => {
  assert.deepEqual(await almacen.leerHistorialIa('p1'), []);
  assert.deepEqual(await almacen.leerControlIa('p1'), {});
  await Promise.all(Array.from({ length: 12 }, (_, i) => almacen.guardarEnHistorialIa('p1', {
    id: `r${i}`, porcentaje: 93 - i, palabras: `texto ${i}`, ia: '101',
  })));
  const historial = await almacen.leerHistorialIa('p1');
  assert.equal(historial.length, 10);
  assert.deepEqual(historial.map((r) => r.id), Array.from({ length: 10 }, (_, i) => `r${i + 2}`));
  assert.equal(historial[0].palabras, 'texto 2');
  assert.deepEqual(await almacen.leerHistorialIa('p2'), []);
});

test('el OCR reemplaza su ronda en el historial sin duplicarla ni cambiar de orden', async () => {
  await almacen.guardarEnHistorialIa('ocr', { id: 'r1', leyendo: true });
  await almacen.guardarEnHistorialIa('ocr', { id: 'r2', porcentaje: 76 });
  await almacen.guardarEnHistorialIa('ocr', { id: 'r1', porcentaje: 73, palabras: 'leído', ia: '1' });
  const historial = await almacen.leerHistorialIa('ocr');
  assert.deepEqual(historial.map((r) => r.porcentaje), [73, 76]);
  assert.equal(historial[0].leyendo, undefined);
  await almacen.guardarEnHistorialIa('ocr', { id: 'olvidado', porcentaje: 93 }, { soloExistente: true });
  assert.equal((await almacen.leerHistorialIa('ocr')).length, 2);
});

test('al quitar el documento borra historial y estado, y no cambia el reporte vigente al archivar', async () => {
  await almacen.guardarReporteIaDeDocumento('p1', { porcentaje: 76 });
  await almacen.guardarControlIa('p1', { prueba: { ids: [1] } });
  await almacen.guardarEnHistorialIa('p1', { id: 'ultima', porcentaje: 73 });
  assert.equal((await almacen.leerReporteIaDeDocumento('p1')).porcentaje, 76);
  assert.equal(await almacen.borrarDocumento('p1'), true);
  assert.deepEqual(await almacen.leerHistorialIa('p1'), []);
  assert.deepEqual(await almacen.leerControlIa('p1'), {});
});
