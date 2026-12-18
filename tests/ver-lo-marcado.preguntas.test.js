'use strict';

/**
 * "ver_lo_marcado" con un Word de otro tema o con un reporte mal leído.
 *
 * 7-dic-2026: el aviso de «este Word no es de tu tesis» llegaba pegado a los
 * párrafos, Claude ya había trabajado y la pregunta salía tarde y junto a otra.
 * Y un reporte del 22 % leído con el lector viejo (140 palabras marcadas) daba
 * «0 párrafos»: Claude se inventaba causas y reescribía el documento entero.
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
const { REGLAS_DE_CONVERSACION, REGLAS_DE_CONVERSACION_DOCENTE } = require('../src/modules/mcp/mcp.conversacion');
const { construirServidor } = require('../src/modules/mcp/mcp.tools');

let otroTema = false;
let enWord = null;
let lecturas = 0;

licenseService.recordUsage = async () => {};
temaAtado.aplica = () => true;
temaAtado.avisoDeDocumentoAparte = () => (otroTema ? '«derecho.docx» NO es de su tesis.' : null);
projectRepository.buscar = async () => ({ id: 'p-1', tema: 'Fatiga ocupacional en enfermería' });
documentoService.textoParaElTema = async () => ({ texto: 'Reforma judicial', nombre: 'derecho.docx' });
documentoService.lecturaDelReporte = async () => null;
documentoService.fichaDe = async () => enWord;
documentoService.ver = async () => { lecturas += 1; return enWord; };
redaccion.loMarcadoEnCapitulos = async () => ({ sinTexto: true, sinReporte: false });
redaccion.voz = async () => null;

const WORD_MARCADO = {
  nombre: 'derecho.docx',
  tipoReporte: 'similitud',
  marcados: 2,
  pendientes: 2,
  lineas: ['¶5 (40 % coincide) Un párrafo marcado.', '¶7 (30 % coincide) Otro párrafo marcado.'],
  reporteSimilitud: { porcentaje: 23 },
};

function verLoMarcado(argumentos) {
  registradas = new Map();
  construirServidor({ id: 'lic-1', productCode: 'METODO_DE_TESIS_HUMANIZADOR', user: { id: 'u-1' } });
  return registradas.get('ver_lo_marcado')(argumentos);
}

const salida = (r) => r.content.map((c) => c.text).join('\n');

test('con un Word de otro tema, primero pregunta y no da ningún párrafo', async () => {
  otroTema = true;
  enWord = WORD_MARCADO;
  const t = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(t, /¿Trabajo con ese Word\?/);
  assert.match(t, /no es de tu tesis/);
  assert.match(t, /"otroDocumento": true/);
  assert.doesNotMatch(t, /¶5/);
});

test('la pregunta sale una sola vez: si vuelve a llamar sin "otroDocumento", da los párrafos', async () => {
  otroTema = true;
  enWord = { ...WORD_MARCADO, nombre: 'pension65-otro.docx' };
  const primera = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(primera, /¿Trabajo con ese Word\?/);
  const segunda = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(segunda, /¶5 \(40 % coincide\)/);
  assert.doesNotMatch(segunda, /¿Trabajo con ese Word\?/);
});

test('cuando ya dijo que sí, da los párrafos', async () => {
  otroTema = true;
  enWord = WORD_MARCADO;
  const t = salida(await verLoMarcado({ reporte: 'similitud', otroDocumento: true }));
  assert.match(t, /¶5 \(40 % coincide\)/);
  assert.doesNotMatch(t, /¿Trabajo con ese Word\?/);
});

test('la pregunta de otro tema precede al servicio: no da por mostrada la pausa genérica', async () => {
  otroTema = true;
  enWord = { nombre: 'generico-otro-tema.docx', tipoReporte: 'todo', avisoGenerico: true };
  const antes = lecturas;
  const primera = salida(await verLoMarcado({ reporte: 'todo', sinMaterial: true }));
  assert.match(primera, /¿Trabajo con ese Word\?/);
  assert.doesNotMatch(primera, /AVISO DE TEXTO GENÉRICO/);
  assert.equal(lecturas, antes);
  const segunda = salida(await verLoMarcado({ reporte: 'todo', otroDocumento: true, sinMaterial: true }));
  assert.match(segunda, /AVISO DE TEXTO GENÉRICO/);
  assert.doesNotMatch(segunda, /¿Trabajo con ese Word\?/);
  assert.equal(lecturas, antes + 1);
});

test('con un Word de su tema no pregunta nada', async () => {
  otroTema = false;
  enWord = WORD_MARCADO;
  const t = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(t, /¶5 \(40 % coincide\)/);
});

test('un reporte con % y nada ubicado en su Word pide volver a subirlo, no reescribir todo', async () => {
  otroTema = false;
  enWord = { ...WORD_MARCADO, marcados: 0, pendientes: 0, lineas: [], reporteSimilitud: { porcentaje: 22 } };
  const t = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(t, /22 % de similitud/);
  assert.match(t, /no se leyó bien/);
  assert.match(t, /NO reescribas el documento entero/);
  assert.match(t, /subir_mi_documento/);
});

test('un reporte de menos del 5 % sin nada ubicado no da la alarma de mala lectura', async () => {
  otroTema = false;
  enWord = { ...WORD_MARCADO, marcados: 0, pendientes: 0, lineas: [], reporteSimilitud: { porcentaje: 3 } };
  const t = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.doesNotMatch(t, /no se leyó bien/);
});

test('la pregunta de problemas y objetivos va redactada, sin jerga ni % por párrafo', async () => {
  otroTema = false;
  enWord = WORD_MARCADO;
  const t = salida(await verLoMarcado({ reporte: 'similitud' }));
  assert.match(t, /tus preguntas y objetivos de investigación/);
  assert.match(t, /Primero le pregunto a mi asesor/);
  assert.doesNotMatch(t, /pregúntaselo una vez/);
});

test('las preguntas al tesista van con palabras de todos los días; las del docente no cambian', () => {
  assert.match(REGLAS_DE_CONVERSACION, /7\. Pregunta con palabras de todos los días/);
  assert.match(REGLAS_DE_CONVERSACION, /matriz de consistencia/);
  assert.doesNotMatch(REGLAS_DE_CONVERSACION_DOCENTE, /palabras de todos los días/);
});
