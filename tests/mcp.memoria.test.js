'use strict';

/**
 * El conector no puede ir guardando memoria petición a petición.
 *
 * Caso del 21-dic-2026: el backend murió sin memoria tras dos días encendido.
 * `construirServidor` corre en cada petición y sus `fromJsonSchema({...})` en
 * línea estrenaban objeto cada vez; el ajv único del SDK guardaba cada uno
 * compilado para siempre (unos 90 KB por petición). Esto fija que construir
 * el servidor cientos de veces no deja nada vivo.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const v8 = require('node:v8');
const vm = require('node:vm');

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

const { construirServidor } = require('../src/modules/mcp/mcp.tools');

const usado = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 1048576;
};

const PRODUCTOS = ['METODO_DE_TESIS_HUMANIZADOR', 'METODO_9_SKILLS', 'ARTICULO_SCIENTIFICOS'];
const licencia = (i) => ({ id: 'lic-1', productCode: PRODUCTOS[i % PRODUCTOS.length], user: { id: 'u-1' } });

test('construir el servidor del conector 300 veces no deja memoria retenida', () => {
  // Las primeras compilan lo que cada tipo de trabajo necesita una vez.
  for (let i = 0; i < 30; i += 1) construirServidor(licencia(i));
  const antes = usado();

  for (let i = 0; i < 300; i += 1) construirServidor(licencia(i));
  const crecio = usado() - antes;

  // Con la fuga eran unos 28 MB para 300 servidores.
  assert.ok(crecio < 5, `retuvo ${crecio.toFixed(1)} MB`);
});
