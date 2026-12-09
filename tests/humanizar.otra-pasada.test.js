'use strict';

/**
 * Otra pasada del humanizador sobre lo ya humanizado («humanízalo más»).
 *
 * 8-dic-2026, prueba en claude.ai con Turnitin: 77 % → *% → 0 % → 0 %, y en una
 * conversación nueva «intenta humanizarla más» dio 62 %. Con todo humanizado,
 * "ver_lo_marcado" respondía «no queda ninguno» sin las reglas, y Claude
 * reescribía con su propia receta (frases cortas, «Por ello»). Ahora las reglas
 * y qué hacer según lo que dio Turnitin van también ahí y en "ver_mi_documento".
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const rutaMcp = require.resolve('@modelcontextprotocol/server');
const mcpReal = require('@modelcontextprotocol/server');
let registradas = null;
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

const licenseService = require('../src/modules/licensing/license.service');
const projectRepository = require('../src/modules/projects/project.repository');
const temaAtado = require('../src/modules/licensing/license.tema');
const documentoService = require('../src/modules/projects/documento.service');
const redaccion = require('../src/modules/projects/redaccion.service');
const { construirServidor } = require('../src/modules/mcp/mcp.tools');

let enWord = null;

licenseService.recordUsage = async () => {};
temaAtado.aplica = () => true;
temaAtado.avisoDeDocumentoAparte = () => null;
projectRepository.buscar = async () => ({ id: 'p-1', tema: 'Comprensión lectora en secundaria' });
documentoService.textoParaElTema = async () => ({ texto: 'Comprensión lectora', nombre: 'tesis.docx' });
documentoService.lecturaDelReporte = async () => null;
documentoService.ver = async () => enWord;
redaccion.loMarcadoEnCapitulos = async () => ({ sinTexto: true, sinReporte: false });
redaccion.voz = async () => null;

function herramienta(nombre, argumentos) {
  registradas = new Map();
  construirServidor({ id: 'lic-1', productCode: 'METODO_DE_TESIS_HUMANIZADOR', user: { id: 'u-1' } });
  return registradas.get(nombre)(argumentos);
}

const salida = (r) => r.content.map((c) => c.text).join('\n');

const TODO_HUMANIZADO = { nombre: 'tesis.docx', tipoReporte: 'todo', marcados: 16, pendientes: 0, lineas: [] };

const LEIDO = {
  nombre: 'tesis.docx',
  subidoAt: '2026-12-08T17:00:00.000Z',
  total: 23,
  primero: 1,
  ultimo: 23,
  citados: 0,
  humanizados: 15,
  norma: { familia: 'autor-fecha', elegida: true, nombre: 'APA 7.ª edición' },
  enRojo: 0,
  reporteSimilitud: null,
  lineas: ['¶3 [humanizado] Comprender lo que se lee es hoy una condición para avanzar.'],
  siguiente: null,
};

test('con todo humanizado, "ver_lo_marcado" da las reglas y qué hacer en otra pasada', async () => {
  enWord = TODO_HUMANIZADO;
  const t = salida(await herramienta('ver_lo_marcado', { reporte: 'todo' }));
  assert.match(t, /NO QUEDA NINGUNO POR HUMANIZAR/);
  assert.match(t, /SI PIDE OTRA PASADA/);
  assert.match(t, /NUNCA partas en frases cortas/);
  assert.match(t, /NO es un buen resultado: la meta es 0 %/);
  assert.match(t, /0 %: ya está\. Recomiéndale NO volver a pasarlo/);
  assert.match(t, /"ver_mi_documento"/);
});

test('con todo lo rojo ya trabajado, también van las reglas de otra pasada', async () => {
  enWord = { ...TODO_HUMANIZADO, tipoReporte: 'rojo' };
  const t = salida(await herramienta('ver_lo_marcado', { reporte: 'rojo' }));
  assert.match(t, /NO QUEDA NINGUNO POR TRABAJAR/);
  assert.match(t, /SI PIDE OTRA PASADA/);
  assert.match(t, /NUNCA partas en frases cortas/);
});

test('con párrafos pendientes no se añade lo de otra pasada', async () => {
  enWord = { ...TODO_HUMANIZADO, pendientes: 1, lineas: ['¶4 Un párrafo sin humanizar.'] };
  const t = salida(await herramienta('ver_lo_marcado', { reporte: 'todo' }));
  assert.match(t, /¶4 Un párrafo sin humanizar/);
  assert.doesNotMatch(t, /SI PIDE OTRA PASADA/);
});

test('"ver_mi_documento" con párrafos ya humanizados trae las reglas de otra pasada', async () => {
  enWord = LEIDO;
  const t = salida(await herramienta('ver_mi_documento', {}));
  assert.match(t, /15 humanizados/);
  assert.match(t, /SI PIDE OTRA PASADA/);
  assert.match(t, /NUNCA partas en frases cortas/);
  // La primera tanda pedida con "desde": 1 también es la primera.
  assert.match(salida(await herramienta('ver_mi_documento', { desde: 1 })), /SI PIDE OTRA PASADA/);
});

test('"ver_mi_documento" sin nada humanizado, o en la tanda siguiente, no las repite', async () => {
  enWord = { ...LEIDO, humanizados: 0 };
  assert.doesNotMatch(salida(await herramienta('ver_mi_documento', {})), /SI PIDE OTRA PASADA/);
  enWord = LEIDO;
  assert.doesNotMatch(salida(await herramienta('ver_mi_documento', { desde: 10 })), /SI PIDE OTRA PASADA/);
});
