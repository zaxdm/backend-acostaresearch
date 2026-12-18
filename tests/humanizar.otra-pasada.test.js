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
require('../src/modules/mcp/mcp.recordatorio').conRecordatorio = async (nombre, respuesta) => respuesta;
const { construirServidor } = require('../src/modules/mcp/mcp.tools');

let enWord = null;
let ultimaLectura;

licenseService.recordUsage = async () => {};
temaAtado.aplica = () => true;
temaAtado.avisoDeDocumentoAparte = () => null;
projectRepository.buscar = async () => ({ id: 'p-1', tema: 'Comprensión lectora en secundaria' });
documentoService.textoParaElTema = async () => ({ texto: 'Comprensión lectora', nombre: 'tesis.docx' });
documentoService.lecturaDelReporte = async () => null;
documentoService.ver = async (userId, productCode, opciones) => { ultimaLectura = opciones; return enWord; };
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

test('ia anuncia la prueba como excepción explícita y muestra el historial 93 → 73 → 76', async () => {
  enWord = { ...TODO_HUMANIZADO, tipoReporte: 'ia', pendientes: 10,
    reporteIa: { fuente: 'turnitin', porcentaje: 76 }, rondasIa: [93, 73, 76],
    pruebaIa: { fase: 'prueba', ids: [1, 2] }, lineas: ['¶1 Texto marcado de prueba.'] };
  const t = salida(await herramienta('ver_lo_marcado', { reporte: 'ia' }));
  assert.match(t, /93 % → 73 % → 76 %/);
  assert.match(t, /EXCEPCIÓN A «REESCRÍBELOS TODOS»/);
  assert.match(t, /SOLO la prueba consecutiva ¶1, ¶2/);
  assert.match(t, /subir el reporte nuevo; no sigas/);
  assert.doesNotMatch(t, /hasta que no quede ninguno/);
});

test('prueba guardada y prueba fallida no dicen que se dé otra pasada ni que ya no queda nada', async () => {
  for (const fase of ['medir', 'material', 'sinMedida']) {
    enWord = { ...TODO_HUMANIZADO, tipoReporte: 'ia', pruebaIa: { fase, limpios: 4, total: 10 }, reporteIa: { porcentaje: 76 } };
    const t = salida(await herramienta('ver_lo_marcado', { reporte: 'ia' }));
    assert.match(t, /EXCEPCIÓN/);
    assert.doesNotMatch(t, /SI PIDE OTRA PASADA|NO QUEDA NINGUNO/);
    if (fase === 'material') assert.match(t, /material propio.*fuente real.*"insistir": true/);
    else assert.match(t, /"enlace_del_word".*medirlo.*reporte nuevo/);
  }
});

test('sinMaterial e insistir llegan por separado y la pausa no entrega párrafos, reglas ni voz', async () => {
  enWord = { ...TODO_HUMANIZADO, pendientes: 1, avisoGenerico: true, lineas: ['¶1 Prosa sin apoyos.'], voz: ['Voz privada del autor.'] };
  const t = salida(await herramienta('ver_lo_marcado', { reporte: 'todo', insistir: true, sinMaterial: true }));
  assert.equal(ultimaLectura.insistir, true);
  assert.equal(ultimaLectura.sinMaterial, true);
  assert.match(t, /AVISO DE TEXTO GENÉRICO/);
  assert.match(t, /casi no trae citas, cifras ni casos/);
  assert.match(t, /casi nunca baja la IA/);
  assert.match(t, /NO reescribas nada todavía/);
  assert.match(t, /solo una cosa.*opciones para tocar/);
  assert.match(t, /Tengo casos o datos míos/);
  assert.match(t, /Búscame fuentes reales/);
  assert.match(t, /Seguir sin material.*"sinMaterial": true/);
  assert.match(t, /"buscar_en_la_literatura"/);
  assert.ok(registradas.has('buscar_en_la_literatura'));
  assert.match(t, /visto bueno/);
  assert.match(t, /marcando cuáles van/);
  assert.match(t, /"ver_mi_documento"/);
  assert.match(t, /"humanizar_mi_documento" SOLO los párrafos que él apruebe.*"material"/);
  assert.match(t, /"citar_mi_documento"/);
  assert.match(t, /No inventes datos ni fuentes ni prometas porcentajes/);
  assert.doesNotMatch(t, /¶1|Prosa sin apoyos|Voz privada|VOZ DEL AUTOR|NUNCA partas|NO QUEDA|PÁRRAFOS \(/);
});

test('la pausa tiene prioridad con cero marcados, sin líneas o sin los campos de una tanda', async () => {
  for (const tipoReporte of ['ia', 'todo']) {
    for (const tanda of [{}, { marcados: 0, lineas: [] }, { marcados: 20, lineas: [] },
      { marcados: 20, lineas: [], pruebaIa: { fase: 'medir' } }]) {
      enWord = { nombre: 'generico.docx', tipoReporte, avisoGenerico: true, ...tanda };
      const t = salida(await herramienta('ver_lo_marcado', { reporte: tipoReporte }));
      assert.match(t, /AVISO DE TEXTO GENÉRICO/);
      assert.doesNotMatch(t, /NO QUEDA|No hay ningún Word|EXCEPCIÓN|NUNCA partas/);
    }
  }
});

test('la lectura de ver_mi_documento desactiva la pausa incluso con solo_marcados', async () => {
  enWord = { ...TODO_HUMANIZADO, pendientes: 1, lineas: ['¶4 Un párrafo sin humanizar.'] };
  const t = salida(await herramienta('ver_mi_documento', { solo_marcados: true }));
  assert.equal(ultimaLectura.pausarGenerico, false);
  assert.match(t, /¶4 Un párrafo sin humanizar/);
});

test('un capítulo guardado no consulta ni activa la pausa del Word subido', async () => {
  enWord = { nombre: 'generico.docx', tipoReporte: 'todo', avisoGenerico: true };
  const lecturaAnterior = ultimaLectura;
  const anterior = redaccion.loMarcadoEnCapitulos;
  redaccion.loMarcadoEnCapitulos = async () => ({ marcados: 1, pendientes: 1, lineas: ['[marco-teorico ¶1] Prosa del capítulo.'] });
  try {
    const t = salida(await herramienta('ver_lo_marcado', { reporte: 'todo', capitulo: 'marco-teorico', sinMaterial: true }));
    assert.equal(ultimaLectura, lecturaAnterior);
    assert.match(t, /Prosa del capítulo/);
    assert.doesNotMatch(t, /AVISO DE TEXTO GENÉRICO/);
  } finally { redaccion.loMarcadoEnCapitulos = anterior; }
});

test('corrección 2: los saltados del Word llegan al servicio antes de evaluar la prueba', async () => {
  enWord = { ...TODO_HUMANIZADO, tipoReporte: 'ia', pruebaIa: { fase: 'medir' }, reporteIa: { porcentaje: 76 } };
  await herramienta('ver_lo_marcado', { reporte: 'ia', saltar: ['¶10', '[¶12]'] });
  assert.deepEqual(ultimaLectura.saltar, [10, 12]);
});

test('al guardar la prueba, la respuesta manda medir y no rehacer por Huella ni seguir de una vez', async () => {
  const anterior = documentoService.humanizar;
  documentoService.humanizar = async () => ({ guardados: 10, deshechos: 0, rechazados: [], avisos: ['Aviso de molde'],
    muletillas: [], humanizados: 20, partidos: 0, marcadosPendientes: 10, marcadosPor: 'ia',
    pruebaIa: { fase: 'medir' }, huella: { altos: [{ p: 1 }] } });
  try {
    const t = salida(await herramienta('humanizar_mi_documento', { parrafos: [{ p: 1, texto: 'Texto guardado.' }] }));
    assert.match(t, /Da el Word.*medirlo.*reporte nuevo/);
    assert.doesNotMatch(t, /sigue de una vez|rehaz cada uno una vez|rehazlos y vuelve/);
  } finally { documentoService.humanizar = anterior; }
});
