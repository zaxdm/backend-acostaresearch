'use strict';

/**
 * Nadie escribe a mano en la web la ficha de una fuente sin DOI (8-dic-2026).
 *
 * - "anadir_a_mis_fuentes" acepta "sinDoi" en todos los productos, también en
 *   la tesis (antes Claude escribía las fuentes oficiales a mano y no salían en
 *   las referencias) y sin dirección cuando el tesista adjuntó el archivo.
 * - Una tesis de repositorio se guarda con la ficha oficial de ALICIA si
 *   coincide; si el repositorio tarda, con lo que trajo Claude.
 * - "buscar_en_la_literatura" enseña la dirección de lo que no tiene DOI.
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
        registradas.set(nombre, { ...config, manejador });
      }
    },
  },
};

const { construirServidor } = require('../src/modules/mcp/mcp.tools');
const licenseService = require('../src/modules/licensing/license.service');
const propiasService = require('../src/modules/references/propias.service');
const referenceService = require('../src/modules/references/reference.service');
const alicia = require('../src/modules/references/alicia.client');
const lareferencia = require('../src/modules/references/lareferencia.client');
const openalex = require('../src/modules/references/openalex.client');
const { completarSinDoi } = require('../src/modules/references/identificar.service');
const tesisPeruanas = require('../src/modules/scopus/scopus.alicia');

licenseService.recordUsage = async () => {};
licenseService.releaseLimits = async () => {};

let guardadas = null;
propiasService.importarAMano = async ({ fuentes }) => {
  guardadas = fuentes;
  return { guardadas: fuentes.length, repetidas: 0, total: 7 };
};

const TITULO = 'Gestión de residuos sólidos en estudiantes universitarios del distrito de Pimentel durante 2024';
const FICHA_ALICIA = {
  title: TITULO,
  authors: 'Quispe Díaz, Rosa Elena',
  year: 2025,
  source: 'Universidad Señor de Sipán',
  itemType: 'masterThesis',
  url: 'https://hdl.handle.net/20.500.12802/123',
};
let respuestaAlicia = async () => ({ fichas: [FICHA_ALICIA] });
alicia.buscar = (...a) => respuestaAlicia(...a);
lareferencia.buscar = async () => ({ fichas: [] });
openalex.buscarPorTitulo = async () => [];

function herramientas(productCode) {
  registradas = new Map();
  construirServidor({ id: 'lic', userId: 'u1', productCode });
  return registradas;
}
const esquema = (productCode) =>
  herramientas(productCode).get('anadir_a_mis_fuentes').inputSchema['~standard'].jsonSchema.input();
const textoDe = (r) => r.content.map((c) => c.text).join('\n');

test('"sinDoi" vale en la tesis, el informe y los artículos, y la dirección no es obligatoria', () => {
  for (const codigo of ['METODO_DE_TESIS_HUMANIZADOR', 'INFORME_ESTUDIANTIL', 'ARTICULO_SCIENTIFICOS', 'ARTICULOS_REVIEW']) {
    const e = esquema(codigo);
    assert.ok(e.properties.sinDoi, codigo);
    assert.deepEqual(e.properties.sinDoi.items.required, ['titulo'], codigo);
  }
});

test('las instrucciones ya no mandan al tesista a escribir la ficha en la web', () => {
  for (const [nombre, h] of herramientas('METODO_DE_TESIS_HUMANIZADOR')) {
    assert.doesNotMatch(String(h.description ?? ''), /lo añade el tesista en la web/, nombre);
    assert.doesNotMatch(String(h.description ?? ''), /llenar la ficha a mano/, nombre);
  }
  const anadir = herramientas('METODO_DE_TESIS_HUMANIZADOR').get('anadir_a_mis_fuentes');
  assert.match(anadir.description, /NADIE TIENE QUE ESCRIBIR LA FICHA A MANO/);
});

test('una tesis de repositorio se guarda con la ficha oficial de ALICIA', async () => {
  respuestaAlicia = async () => ({ fichas: [FICHA_ALICIA] });
  guardadas = null;
  const anadir = herramientas('METODO_DE_TESIS_HUMANIZADOR').get('anadir_a_mis_fuentes');
  const r = await anadir.manejador({
    sinDoi: [{ titulo: TITULO, autores: 'Quispe Díaz, R. E.', anio: 2025, tipo: 'tesis', url: 'https://repositorio.uss.edu.pe/x' }],
  });
  assert.equal(guardadas.length, 1);
  assert.equal(guardadas[0].autores, 'Quispe Díaz, Rosa Elena');
  assert.equal(guardadas[0].fuente, 'Universidad Señor de Sipán');
  assert.equal(guardadas[0].grado, 'maestria');
  assert.equal(guardadas[0].url, 'https://repositorio.uss.edu.pe/x', 'se queda la dirección que abrió');
  assert.match(textoDe(r), /ficha oficial del repositorio: «.+» \(ALICIA\)/);
});

test('un archivo adjunto sin dirección se guarda si trae autor; sin autor no', async () => {
  respuestaAlicia = async () => ({ fichas: [] });
  guardadas = null;
  const anadir = herramientas('INFORME_ESTUDIANTIL').get('anadir_a_mis_fuentes');
  const r = await anadir.manejador({
    sinDoi: [
      { titulo: 'Manual de procesos del área de logística', autores: 'Empresa Agroexport S. A. C.', anio: 2023, tipo: 'otro' },
      { titulo: 'Diapositivas de la semana 3' },
    ],
  });
  assert.deepEqual(guardadas.map((f) => f.titulo), ['Manual de procesos del área de logística']);
  assert.equal(guardadas[0].autores, 'Empresa Agroexport S. A. C.', 'sin coincidencia se guarda lo que trajo');
  assert.match(textoDe(r), /No guardé «Diapositivas de la semana 3»/);
  assert.match(textoDe(r), /adjunte en el chat/);
});

test('si ALICIA no contesta a tiempo se guarda lo que trajo Claude', async () => {
  respuestaAlicia = () => new Promise(() => {});
  const fuente = { titulo: TITULO, autores: 'Quispe Díaz, R. E.', tipo: 'tesis', url: 'https://x.pe/1' };
  const inicio = Date.now();
  const { fichas, completadas } = await completarSinDoi([fuente], { tope: 30 });
  assert.ok(Date.now() - inicio < 1000);
  assert.deepEqual(fichas, [fuente]);
  assert.deepEqual(completadas, []);
});

test('"buscar_en_la_literatura" da la dirección de lo que no tiene DOI', async () => {
  referenceService.buscarEnLaLiteratura = async () => ({
    caida: false,
    origen: 'openalex',
    filtrosSinAplicar: [],
    total: 2,
    fuentes: [
      { cita: 'Ríos, A. (2023). Tesis X.', doi: null, enlace: 'https://repositorio.ucv.edu.pe/handle/1', tipo: 'dissertation' },
      { cita: 'Lee, B. (2022). Paper.', doi: '10.1/abc' },
    ],
  });
  const buscar = herramientas('METODO_DE_TESIS_HUMANIZADOR').get('buscar_en_la_literatura');
  const t = textoDe(await buscar.manejador({ tema: 'clima organizacional' }));
  assert.match(t, /Sin DOI · dirección: https:\/\/repositorio\.ucv\.edu\.pe\/handle\/1 · tipo: dissertation/);
  assert.equal((t.match(/Sin DOI · dirección/g) ?? []).length, 1);
  assert.match(t, /se guardan igual, con "anadir_a_mis_fuentes" en "sinDoi"/);
});

test('"buscar_tesis_peruanas" busca en ALICIA y da el id para guardarla', async () => {
  let pedida = null;
  tesisPeruanas.buscar = async (userId, peticion) => {
    pedida = { userId, ...peticion };
    return {
      fuente: 'alicia',
      aliciaEnCamino: false,
      total: 41,
      resultados: [
        { id: 'UNIT_abc123', titulo: 'Satisfacción laboral y desempeño docente en Trujillo', autores: 'Rojas Vega, Ana María', anio: 2021, tipo: 'Tesis de maestría', universidad: 'Universidad Nacional de Trujillo', url: 'https://hdl.handle.net/20.500.14414/1', yaLaTienes: false },
      ],
    };
  };
  const buscar = herramientas('METODO_DE_TESIS_HUMANIZADOR').get('buscar_tesis_peruanas');
  const t = textoDe(await buscar.manejador({ tema: 'satisfacción laboral docentes Trujillo', tipos: ['maestria'] }));
  assert.equal(pedida.userId, 'u1');
  assert.equal(pedida.consulta, 'satisfacción laboral docentes Trujillo');
  assert.deepEqual(pedida.tipos, ['maestria']);
  assert.match(t, /De ALICIA \(RENATI\)/);
  assert.match(t, /Rojas Vega, Ana María \(2021\)\. Satisfacción laboral y desempeño docente en Trujillo\. \[Tesis de maestría, Universidad Nacional de Trujillo\]/);
  assert.match(t, /id: UNIT_abc123/);
  assert.match(t, /"repositorio"/);
});

test('"anadir_a_mis_fuentes" guarda por "repositorio" con la ficha del repositorio', async () => {
  let ids = null;
  tesisPeruanas.importar = async (userId, { ids: lista }) => {
    ids = lista;
    return { guardadas: 2, repetidas: 1, noEncontradas: 0, total: 10 };
  };
  const anadir = herramientas('METODO_DE_TESIS_HUMANIZADOR').get('anadir_a_mis_fuentes');
  const t = textoDe(await anadir.manejador({ repositorio: ['UNIT_abc123', 'UPAO_def456', 'PE_ghi789'] }));
  assert.deepEqual(ids, ['UNIT_abc123', 'UPAO_def456', 'PE_ghi789']);
  assert.match(t, /2 del repositorio guardadas \(1 ya las tenía\)/);
  assert.match(t, /clave AR/);
});
