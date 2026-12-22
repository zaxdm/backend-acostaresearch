'use strict';

/**
 * Tarifas de Anthropic (22-dic-2026).
 *
 * El coste que sale de aquí alimenta los topes de gasto de cada licencia
 * (`costCentsPerMonth`, `costCentsLimitTotal`). Antes, un modelo que no estaba
 * en la tabla costaba 0 y los topes dejaban de frenar sin que nadie lo notara.
 * Precios de platform.claude.com/docs/en/about-claude/pricing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const logger = require('../src/config/logger');
const { estimarCoste, TARIFAS } = require('../src/lib/anthropic');

/** Un millón de cada: el coste es la suma de las tres tarifas. */
const MILLON = {
  input_tokens: 1_000_000,
  output_tokens: 1_000_000,
  cache_read_input_tokens: 1_000_000,
};

const cerca = (real, esperado) => assert.ok(Math.abs(real - esperado) < 1e-9, `${real} ≠ ${esperado}`);

test('modelos actuales: entrada, salida y lectura de caché de la página oficial', () => {
  cerca(estimarCoste('claude-opus-5-6', MILLON), 4 + 20 + 0.2);
  cerca(estimarCoste('claude-opus-5-5', MILLON), 4 + 20 + 0.2);
  cerca(estimarCoste('claude-sonnet-5-6', MILLON), 2 + 10 + 0.1);
  cerca(estimarCoste('claude-sonnet-5-5', MILLON), 2 + 10 + 0.1);
  cerca(estimarCoste('claude-opus-5', MILLON), 5 + 25 + 0.5);
  cerca(estimarCoste('claude-sonnet-5', MILLON), 2 + 10 + 0.2);
  cerca(estimarCoste('claude-haiku-4-5', MILLON), 1 + 5 + 0.1);
});

test('Haiku 5.5 cobra el tramo alto cuando el prompt pasa de 100 000 tokens', () => {
  const corto = { input_tokens: 50_000, output_tokens: 1_000_000, cache_read_input_tokens: 0 };
  cerca(estimarCoste('claude-haiku-5-5', corto), 0.05 * 0.1 + 0.5);

  const largo = { input_tokens: 60_000, output_tokens: 1_000_000, cache_read_input_tokens: 60_000 };
  cerca(estimarCoste('claude-haiku-5-5', largo), 0.06 * 0.5 + 2.5 + 0.06 * 0.05);
});

test('admite el id con fecha o con prefijo de proveedor', () => {
  const base = estimarCoste('claude-opus-5-5', MILLON);
  cerca(estimarCoste('anthropic:claude-opus-5-5', MILLON), base);
  cerca(estimarCoste('global.anthropic.claude-opus-5-5', MILLON), base);
  cerca(estimarCoste('claude-haiku-4-5-20251001', MILLON), estimarCoste('claude-haiku-4-5', MILLON));
});

test('modelo desconocido: no da 0, usa la tarifa más cara y avisa una sola vez', (t) => {
  const avisos = [];
  t.mock.method(logger, 'warn', (...args) => avisos.push(args));

  const coste = estimarCoste('claude-inventado-9', MILLON);
  assert.ok(coste > 0, 'un modelo desconocido no puede salir gratis');

  const masCaro = Math.max(...Object.keys(TARIFAS).map((modelo) => estimarCoste(modelo, MILLON)));
  assert.ok(coste >= masCaro, `${coste} debería ser al menos ${masCaro}`);

  estimarCoste('claude-inventado-9', MILLON);
  estimarCoste('claude-inventado-9', MILLON);
  assert.equal(avisos.length, 1, 'un aviso por modelo, no uno por llamada');
});
