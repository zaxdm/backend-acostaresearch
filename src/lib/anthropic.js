'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const env = require('../config/env');
const logger = require('../config/logger');

// Sin clave la función queda desactivada; el servicio responde 503 con un código
// claro en lugar de reventar al arrancar.
const client = env.rewriteEnabled
  ? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
  : null;

if (!env.rewriteEnabled) {
  logger.warn('ANTHROPIC_API_KEY sin configurar: el reescritor está desactivado');
}

/**
 * Tarifas por millón de tokens, en USD. Sirven para estimar el coste de cada
 * reescritura y poder auditar el gasto por usuario.
 * Fuente: platform.claude.com/docs/en/about-claude/pricing (consultada el
 * 22-dic-2026); revisar si cambian. `cache` es el precio de lectura de caché.
 * Haiku 5.5 cobra más cuando el prompt pasa de 100 000 tokens: va en `largo`.
 */
const TARIFAS = Object.freeze({
  'claude-opus-5-6': { entrada: 4, salida: 20, cache: 0.2 },
  'claude-opus-5-5': { entrada: 4, salida: 20, cache: 0.2 },
  'claude-opus-5': { entrada: 5, salida: 25, cache: 0.5 },
  'claude-sonnet-5-6': { entrada: 2, salida: 10, cache: 0.1 },
  'claude-sonnet-5-5': { entrada: 2, salida: 10, cache: 0.1 },
  'claude-sonnet-5': { entrada: 2, salida: 10, cache: 0.2 },
  'claude-haiku-5-5': {
    entrada: 0.1,
    salida: 0.5,
    cache: 0.01,
    largo: { desde: 100_000, entrada: 0.5, salida: 2.5, cache: 0.05 },
  },
  'claude-haiku-4-5': { entrada: 1, salida: 5, cache: 0.1 },
});

/**
 * Respaldo para un modelo que no está en la tabla: lo más caro de cada columna.
 * Devolver 0 dejaba los topes de gasto de las licencias sin frenar nada; así
 * se cobra de más hasta que alguien añada la tarifa, nunca de menos.
 */
const TARIFA_DE_RESPALDO = Object.freeze({
  entrada: Math.max(...Object.values(TARIFAS).map((t) => t.entrada)),
  salida: Math.max(...Object.values(TARIFAS).map((t) => t.salida)),
  cache: Math.max(...Object.values(TARIFAS).map((t) => t.cache)),
});

/** Modelos desconocidos ya avisados: un aviso por modelo, no uno por llamada. */
const avisados = new Set();

/**
 * Deja el id como en la tabla: sin prefijo de proveedor (`anthropic:`,
 * `bedrock:`, `global.anthropic.`), sin fecha (`-20251001`, `@20251001`) y sin
 * la versión de Bedrock (`-v1:0`).
 */
function normalizarModelo(model) {
  return String(model ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:anthropic|bedrock|vertex):/, '')
    .replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/[-@]\d{8}$/, '');
}

/** Coste estimado en USD a partir del uso que devuelve la API. */
function estimarCoste(model, usage) {
  let tarifa = TARIFAS[normalizarModelo(model)];
  if (!tarifa) {
    if (!avisados.has(model)) {
      avisados.add(model);
      logger.warn(
        { modelo: model },
        'Modelo sin tarifa en TARIFAS: se estima con la más cara hasta que se añada',
      );
    }
    tarifa = TARIFA_DE_RESPALDO;
  }

  const prompt =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0);
  if (tarifa.largo && prompt > tarifa.largo.desde) tarifa = tarifa.largo;

  const entrada = (usage.input_tokens ?? 0) / 1_000_000;
  const salida = (usage.output_tokens ?? 0) / 1_000_000;
  const cache = (usage.cache_read_input_tokens ?? 0) / 1_000_000;

  return entrada * tarifa.entrada + salida * tarifa.salida + cache * tarifa.cache;
}

module.exports = { client, Anthropic, estimarCoste, TARIFAS, normalizarModelo };
