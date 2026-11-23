'use strict';

/**
 * Libros académicos y guías (códigos LIBRO*, 23-nov-2026): una modalidad de
 * tesis, como el TSP. El Word del libro sale con portada e índice, sin la hoja
 * de jurado ni el asesor; la tesis sigue igual.
 *
 * La base, el disco y el catálogo se sustituyen; el Word es el de verdad.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');

const estado = { proyecto: null, textos: {}, producto: 'LIBRO_ACADEMICO' };

const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

sustituir('../src/modules/projects/project.repository', {
  buscar: async () => estado.proyecto,
  asegurar: async () => estado.proyecto,
  nombreDe: async () => 'Benicio Acosta Enríquez',
  listarDeUsuario: async () => (estado.proyecto ? [estado.proyecto] : []),
  productosConLicencia: async () => [estado.producto],
  productosConVariasTesis: async () => [],
  nombresDeProducto: async () => new Map(),
  guardarEtapa: async () => ({}),
});

sustituir('../src/modules/projects/project.storage', {
  leerFichaDeDocumento: async () => null,
  leer: async (projectId, clave) => estado.textos[clave] ?? null,
  leerPlantilla: async () => null,
  leerVerificacion: async () => ({}),
});

sustituir('../src/modules/skills/skill.service', {
  listCatalog: async () => [
    { code: 'libro-fase0-plan', displayName: '0 · El plan del libro' },
    { code: 'libro-fase2-capitulos', displayName: '2 · Los capítulos' },
    { code: 'tesis-fase1-introduccion', displayName: '1 · Capítulo I · Introducción' },
  ],
  findByCode: async () => null,
});

sustituir('../src/modules/references/reference.service', { porClaves: async () => [] });
sustituir('../src/modules/zotero/biblioteca.repository', { deUsuario: async () => null });
sustituir('../src/modules/mendeley/mendeley.repository', { deUsuario: async () => null });

const projectService = require('../src/modules/projects/project.service');
const { perfilDe, esTesisDelMetodo, verificaCitas, traeHerramientas, TESIS } = require('../src/modules/productos/producto.perfil');
const { FASES_DE_TRABAJO, NUNCA_EN_EL_DOCUMENTO } = require('../src/modules/projects/project.esquema');
const { definicionDe } = require('../src/modules/projects/project.etapas');

function empezar(producto, capitulo) {
  estado.producto = producto;
  estado.textos = { [capitulo]: '## 1.1 Qué es Lean Six Sigma\n\nUna forma de mejorar procesos.' };
  estado.proyecto = {
    id: 'p1',
    productCode: producto,
    tema: 'Lean Six Sigma Green Belt: guía metodológica',
    carrera: null,
    universidad: null,
    autor: null,
    asesor: 'Dr. Pérez',
    estiloCitas: null,
    idiomaCitas: null,
    plantillaAt: null,
    stages: [{ skillCode: capitulo, estado: 'EN_CURSO', palabras: 10 }],
  };
}

async function textosDelWord(producto) {
  const word = await projectService.armarWord('u1', producto);
  const xml = new AdmZip(word.buffer).getEntry('word/document.xml').getData().toString('utf8');
  return { word, textos: [...xml.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]) };
}

test('lo que empieza por LIBRO es el libro, con el tipo de una tesis', () => {
  const libro = perfilDe('LIBRO_ACADEMICO');
  assert.notEqual(libro, TESIS);
  assert.equal(libro.tipo, 'tesis');
  assert.equal(libro.modalidad, 'libro');
  assert.equal(libro.tuObra, 'tu libro');
  assert.equal(libro.ruta, 'Ruta del Libro académico');
  assert.equal(libro.archivo, 'libro');
  assert.ok(Object.isFrozen(libro));
});

test('no es tesis del método, no verifica citas y trae las herramientas', () => {
  assert.equal(esTesisDelMetodo('LIBRO_ACADEMICO'), false);
  assert.equal(verificaCitas('LIBRO_ACADEMICO'), false);
  assert.equal(traeHerramientas('LIBRO_ACADEMICO'), true);
});

test('el plan y el mapa de fuentes no se imprimen; el plan guarda un índice de hasta 24', () => {
  assert.ok(FASES_DE_TRABAJO.has('libro-fase0-plan'));
  assert.ok(NUNCA_EN_EL_DOCUMENTO.has('libro-fase0-plan'));
  assert.ok(NUNCA_EN_EL_DOCUMENTO.has('libro-fase1-fuentes'));
  assert.equal(definicionDe('libro-fase0-plan').campos.capitulos.maximo, 24);
});

test('el Word del libro: portada sin asesor y sin hoja de jurado', async () => {
  empezar('LIBRO_ACADEMICO', 'libro-fase2-capitulos');
  const { textos } = await textosDelWord('LIBRO_ACADEMICO');
  assert.ok(textos.includes('Lean Six Sigma Green Belt: guía metodológica'));
  assert.ok(!textos.some((t) => t.startsWith('Asesor')), 'sin asesor');
  assert.ok(!textos.includes('Jurado evaluador'), 'sin jurado');
});

test('la tesis sigue con asesor y hoja de jurado', async () => {
  empezar('METODO_DE_TESIS', 'tesis-fase1-introduccion');
  const { textos } = await textosDelWord('METODO_DE_TESIS');
  assert.ok(textos.some((t) => t.startsWith('Asesor')));
  assert.ok(textos.includes('Jurado evaluador'));
});
