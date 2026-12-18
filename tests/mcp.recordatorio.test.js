'use strict';

/**
 * El recordatorio de guardar en la respuesta de las herramientas del conector.
 *
 * Caso del 17-dic-2026: una tesista amplió su marco teórico en ChatGPT durante
 * horas, el asistente no lo volvió a guardar y al llenarse la conversación lo
 * trabajado no estaba en el Word. Esto fija que, con un capítulo en curso, el
 * servidor recuerda guardar cada tantas llamadas sin guardado, y que no
 * molesta cuando no toca.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const estado = { enCurso: 1, ultimoGuardado: null, llamadas: 0, falla: false, consultas: [] };

sustituir('../src/lib/prisma', {
  projectStage: {
    count: async ({ where }) => {
      if (estado.falla) throw new Error('base caída');
      estado.consultas.push(where);
      return estado.enCurso;
    },
  },
  licenseUsage: {
    findFirst: async () => (estado.ultimoGuardado ? { createdAt: estado.ultimoGuardado } : null),
    count: async ({ where }) => {
      estado.desde = where.createdAt.gt;
      return estado.llamadas;
    },
  },
});

const recordatorio = require('../src/modules/mcp/mcp.recordatorio');

const LICENCIA = { id: 'lic1', productCode: 'METODO_DE_TESIS_HUMANIZADOR', user: { id: 'u1' } };
const respuesta = () => ({ content: [{ type: 'text', text: 'RESPUESTA' }] });
const textos = (r) => r.content.map((c) => c.text);

function poner(cambios) {
  Object.assign(estado, { enCurso: 1, ultimoGuardado: null, llamadas: 0, falla: false, consultas: [] }, cambios);
}

test('con un capítulo en curso y 8 llamadas sin guardar, se añade el recordatorio al final', async () => {
  poner({ llamadas: recordatorio.CADA_CUANTAS });
  const r = await recordatorio.conRecordatorio('buscar_fuentes', respuesta(), LICENCIA);
  assert.deepEqual(textos(r), ['RESPUESTA', recordatorio.TEXTO]);
  assert.match(recordatorio.TEXTO, /guardar_capitulo/);
  assert.deepEqual(estado.consultas[0], {
    estado: 'EN_CURSO',
    project: { userId: 'u1', productCode: 'METODO_DE_TESIS_HUMANIZADOR' },
  });
});

test('antes del umbral no se recuerda nada', async () => {
  poner({ llamadas: recordatorio.CADA_CUANTAS - 1 });
  const r = await recordatorio.conRecordatorio('redactar', respuesta(), LICENCIA);
  assert.deepEqual(textos(r), ['RESPUESTA']);
});

test('no se repite en cada llamada: solo cada tantas', async () => {
  const salen = [];
  for (let n = 1; n <= recordatorio.CADA_CUANTAS * 2 + 1; n += 1) {
    poner({ llamadas: n });
    const r = await recordatorio.conRecordatorio('redactar', respuesta(), LICENCIA);
    if (r.content.length > 1) salen.push(n);
  }
  assert.deepEqual(salen, [recordatorio.CADA_CUANTAS, recordatorio.CADA_CUANTAS * 2]);
});

test('sin ningún capítulo en curso no hay recordatorio', async () => {
  poner({ enCurso: 0, llamadas: recordatorio.CADA_CUANTAS });
  const r = await recordatorio.conRecordatorio('redactar', respuesta(), LICENCIA);
  assert.deepEqual(textos(r), ['RESPUESTA']);
});

test('ni en las herramientas que guardan ni en estado_licencia', async () => {
  poner({ llamadas: recordatorio.CADA_CUANTAS });
  for (const nombre of [...recordatorio.HERRAMIENTAS_QUE_GUARDAN, 'estado_licencia']) {
    const r = await recordatorio.conRecordatorio(nombre, respuesta(), LICENCIA);
    assert.deepEqual(textos(r), ['RESPUESTA'], nombre);
  }
});

test('ni en una respuesta de error', async () => {
  poner({ llamadas: recordatorio.CADA_CUANTAS });
  const r = await recordatorio.conRecordatorio('redactar', { ...respuesta(), isError: true }, LICENCIA);
  assert.deepEqual(textos(r), ['RESPUESTA']);
});

test('si la base falla, la herramienta responde igual', async () => {
  poner({ falla: true, llamadas: recordatorio.CADA_CUANTAS });
  const original = respuesta();
  const r = await recordatorio.conRecordatorio('redactar', original, LICENCIA);
  assert.equal(r, original);
});

test('cuenta desde el último guardado si es de esta sesión, y si no desde el inicio de la ventana', async () => {
  const ahora = new Date('2026-12-17T22:00:00Z');

  poner({ ultimoGuardado: new Date('2026-12-17T21:00:00Z') });
  await recordatorio.llamadasSinGuardar({ licenseId: 'lic1', userId: 'u1', productCode: 'X', ahora });
  assert.equal(estado.desde.toISOString(), '2026-12-17T21:00:00.000Z');

  poner({ ultimoGuardado: new Date('2026-12-16T10:00:00Z') });
  await recordatorio.llamadasSinGuardar({ licenseId: 'lic1', userId: 'u1', productCode: 'X', ahora });
  assert.equal(estado.desde.toISOString(), '2026-12-17T16:00:00.000Z');
});

test('el esquema de guardar_capitulo de la tesis admite «seccion» y «despuesDe»', () => {
  const { GUARDAR_CAPITULO } = require('../src/modules/mcp/mcp.esquemas');
  assert.equal(GUARDAR_CAPITULO.properties.seccion.type, 'string');
  assert.equal(GUARDAR_CAPITULO.properties.despuesDe.type, 'string');
});

test('construirServidor añade el recordatorio a la respuesta de una herramienta cualquiera', async () => {
  sustituir('../src/modules/licensing/license.service', { recordUsage: async () => {} });
  sustituir('../src/modules/projects/documento.service', { aviso: async () => null });
  sustituir('../src/modules/projects/project.consejos', { consejoPara: async () => null });
  sustituir('../src/modules/projects/project.service', {
    resumen: async () => 'PANORAMA',
    tesisDelMetodo: async () => [],
  });

  const rutaMcp = require.resolve('@modelcontextprotocol/server');
  const mcpReal = require('@modelcontextprotocol/server');
  const registradas = new Map();
  require.cache[rutaMcp] = {
    id: rutaMcp,
    filename: rutaMcp,
    loaded: true,
    exports: {
      fromJsonSchema: mcpReal.fromJsonSchema,
      McpServer: class {
        registerTool(nombre, config, manejador) {
          registradas.set(nombre, manejador);
        }
      },
    },
  };

  const { construirServidor } = require('../src/modules/mcp/mcp.tools');
  construirServidor({ id: 'lic1', productCode: 'METODO_9_SKILLS', user: { id: 'u1' }, delivery: 'SKILLS' });

  poner({ llamadas: recordatorio.CADA_CUANTAS });
  const con = await registradas.get('mi_proyecto')({});
  assert.deepEqual(textos(con), ['PANORAMA', recordatorio.TEXTO]);

  poner({ llamadas: 1 });
  const sin = await registradas.get('mi_proyecto')({});
  assert.deepEqual(textos(sin), ['PANORAMA']);
});
