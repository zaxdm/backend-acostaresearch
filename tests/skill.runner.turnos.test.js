'use strict';

/**
 * Runner de la Skills API: historial válido y turnos a medias (22-dic-2026).
 *
 * - `recortar()` con 41 mensajes dejaba dos `assistant` seguidos (la API
 *   responde 400) y podía separar un `tool_use` de su `tool_result`.
 * - `pause_turn` y `max_tokens` se guardaban como si el turno hubiera
 *   terminado.
 *
 * Cliente de Anthropic y base de datos de mentira: no sale ninguna petición.
 */

process.env.ANTHROPIC_API_KEY = 'sk-prueba';
process.env.SKILLS_SIMULADAS = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// ── Cliente de Anthropic de mentira ────────────────────────────────────────
const llamadas = [];
let respuestas = [];

const rutaSdk = require.resolve('@anthropic-ai/sdk');
require.cache[rutaSdk] = {
  id: rutaSdk,
  filename: rutaSdk,
  loaded: true,
  exports: class AnthropicFalso {
    constructor() {
      this.messages = {
        stream(params) {
          llamadas.push(structuredClone(params));
          return { finalMessage: async () => respuestas.shift() };
        },
      };
    }
  },
};

// ── Base de datos de mentira ───────────────────────────────────────────────
let sesionGuardada = null;
let guardado = null;

const rutaPrisma = path.resolve(__dirname, '../src/lib/prisma.js');
require.cache[rutaPrisma] = {
  id: rutaPrisma,
  filename: rutaPrisma,
  loaded: true,
  exports: {
    mcpSession: {
      findUnique: async () => sesionGuardada,
      upsert: async (args) => {
        guardado = args;
      },
    },
  },
};

const skillRunner = require('../src/modules/skills/skill.runner');
const { recortar } = skillRunner;
const env = require('../src/config/env');
const { estimarCoste } = require('../src/lib/anthropic');

const SKILL = { code: 'marco', anthropicSkillId: 'skill_1', displayName: 'Marco', skillMdBytes: 3000 };

/** Historial alterno de `n` mensajes que empieza por el usuario. */
function historial(n) {
  return Array.from({ length: n }, (_, i) =>
    i % 2 === 0 ? { role: 'user', content: `u${i}` } : { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
  );
}

function conTool(mensajes, indiceUso) {
  const copia = structuredClone(mensajes);
  copia[indiceUso] = {
    role: 'assistant',
    content: [{ type: 'tool_use', id: `t${indiceUso}`, name: 'x', input: {} }],
  };
  copia[indiceUso + 1] = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: `t${indiceUso}`, content: 'ok' }],
  };
  return copia;
}

/** Comprueba lo que la API exige al historial. */
function assertValido(mensajes) {
  assert.ok(mensajes.length > 0);
  assert.equal(mensajes[0].role, 'user', 'tiene que empezar por el usuario');
  for (let i = 1; i < mensajes.length; i += 1) {
    assert.notEqual(mensajes[i].role, mensajes[i - 1].role, `dos «${mensajes[i].role}» seguidos en ${i}`);
  }
  const bloques = (m) => (Array.isArray(m.content) ? m.content : []);
  mensajes.forEach((m, i) => {
    for (const b of bloques(m)) {
      if (b.type === 'tool_use') {
        const sig = mensajes[i + 1];
        assert.ok(
          sig && bloques(sig).some((r) => r.type === 'tool_result' && r.tool_use_id === b.id),
          `tool_use ${b.id} sin su resultado`,
        );
      }
      if (b.type === 'tool_result') {
        const ant = mensajes[i - 1];
        assert.ok(
          ant && bloques(ant).some((u) => u.type === 'tool_use' && u.id === b.tool_use_id),
          `tool_result ${b.tool_use_id} sin su tool_use`,
        );
      }
    }
  });
}

test('recortar con 41 mensajes: alterna, empieza por user y conserva arranque y final', () => {
  const entrada = historial(41);
  const salida = recortar(entrada);
  assertValido(salida);
  assert.ok(salida.length <= 40);
  assert.equal(salida[0].content, 'u0');
  assert.equal(salida.at(-1).content, 'u40');
});

test('recortar con 40, 5 y 2 mensajes: no cambia nada', () => {
  for (const n of [40, 5, 2]) {
    const entrada = historial(n);
    const salida = recortar(entrada);
    assert.deepEqual(salida, entrada);
    assertValido(salida);
  }
});

test('recortar no separa un tool_use de su tool_result (en el arranque ni en la cola)', () => {
  for (const indice of [1, 3, 5, 7, 35]) {
    const entrada = conTool(historial(43), indice);
    assertValido(entrada);
    const salida = recortar(entrada);
    assertValido(salida);
    assert.ok(salida.length <= 40);
    assert.equal(salida.at(-1).content, 'u42');
  }
});

test('ejecutar manda a la API un historial válido cuando hay que recortar', async () => {
  llamadas.length = 0;
  sesionGuardada = { skillCode: 'marco', messages: JSON.stringify(historial(40)), turns: 20 };
  respuestas = [
    { stop_reason: 'end_turn', content: [{ type: 'text', text: 'hecho' }], usage: { input_tokens: 10, output_tokens: 10 } },
  ];

  await skillRunner.ejecutar({ licenseId: 1, skill: SKILL, mensaje: 'siguiente' });

  assertValido(llamadas[0].messages);
  assertValido(JSON.parse(guardado.update.messages));
});

test('pause_turn: reenvía para continuar, suma el coste de las vueltas y guarda un solo turno', async () => {
  llamadas.length = 0;
  sesionGuardada = null;
  const uso = { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0 };
  respuestas = [
    {
      stop_reason: 'pause_turn',
      content: [{ type: 'text', text: 'Empiezo.' }, { type: 'server_tool_use', id: 's1', name: 'code_execution', input: {} }],
      container: { id: 'cont_1', expires_at: '2030-01-01T00:00:00Z' },
      usage: uso,
    },
    {
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Terminado.' }],
      container: { id: 'cont_1', expires_at: '2030-01-01T00:00:00Z' },
      usage: uso,
    },
  ];

  const r = await skillRunner.ejecutar({ licenseId: 1, skill: SKILL, mensaje: 'hola' });

  assert.equal(llamadas.length, 2, 'tiene que reenviar tras pause_turn');
  const segunda = llamadas[1];
  assert.equal(segunda.messages.at(-1).role, 'assistant', 'la continuación no lleva mensaje del usuario');
  assert.equal(segunda.messages.at(-1).content[1].type, 'server_tool_use');
  assert.equal(segunda.container.id, 'cont_1', 'sigue en el mismo contenedor');

  assert.equal(r.inputTokens, 2_000_000, 'el consumo de las dos vueltas');
  const unaVuelta = estimarCoste(env.REWRITE_MODEL, uso);
  assert.ok(unaVuelta > 0);
  assert.equal(r.costCents, Math.ceil(2 * unaVuelta * 100), 'el coste de las dos vueltas');
  assert.match(r.texto, /Empiezo\.[\s\S]*Terminado\./);
  assert.equal(r.incompleta, false);

  const guardados = JSON.parse(guardado.create.messages);
  assertValido(guardados);
  assert.equal(guardados.length, 2, 'usuario + un solo turno del asistente');
});

test('pause_turn sin fin: como mucho 3 continuaciones y se entrega como incompleta', async () => {
  llamadas.length = 0;
  sesionGuardada = null;
  const pausa = () => ({
    stop_reason: 'pause_turn',
    content: [{ type: 'text', text: 'sigo' }, { type: 'server_tool_use', id: 's', name: 'code_execution', input: {} }],
    usage: { input_tokens: 10, output_tokens: 10 },
  });
  respuestas = [pausa(), pausa(), pausa(), pausa(), pausa(), pausa()];

  const r = await skillRunner.ejecutar({ licenseId: 1, skill: SKILL, mensaje: 'hola' });

  assert.equal(llamadas.length, 4, 'la primera y tres continuaciones');
  assert.equal(r.incompleta, true);
  assert.match(r.texto, /continúa/);
  const guardados = JSON.parse(guardado.create.messages);
  assertValido(guardados);
  assert.ok(
    guardados.at(-1).content.every((b) => b.type === 'text'),
    'no se guarda un bloque de herramienta a medias',
  );
});

test('max_tokens: no se guarda como respuesta completa, avisa y cobra lo gastado', async () => {
  llamadas.length = 0;
  sesionGuardada = null;
  respuestas = [
    {
      stop_reason: 'max_tokens',
      content: [{ type: 'thinking', thinking: '…', signature: 'x' }, { type: 'text', text: 'Capítulo a medi' }],
      usage: { input_tokens: 1_000, output_tokens: 8_000 },
    },
  ];

  const r = await skillRunner.ejecutar({ licenseId: 1, skill: SKILL, mensaje: 'redacta' });

  assert.equal(llamadas.length, 1, 'max_tokens no se reenvía solo');
  assert.equal(r.incompleta, true);
  assert.match(r.texto, /^Capítulo a medi/);
  assert.match(r.texto, /continúa/);
  assert.ok(r.costCents > 0, 'lo gastado cuenta para los topes');

  const ultimo = JSON.parse(guardado.create.messages).at(-1);
  assert.equal(ultimo.role, 'assistant');
  assert.ok(ultimo.content.every((b) => b.type === 'text'));
  assert.match(ultimo.content.map((b) => b.text).join(''), /a medias/);
});
