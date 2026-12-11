'use strict';

/**
 * Una licencia, un tema (22-nov-2026).
 *
 * Se podía decir a Claude «no guardes mi avance» y llevar varias tesis con una
 * sola licencia: `redactar` entregaba el método sin mirar el tema. Esto fija
 * que sin tema guardado solo sale la fase del tema, que otra investigación no
 * recibe el método (y deja la alerta OTRO_TEMA), que el tema no se reescribe
 * por otro con trabajo guardado. Desde el 6-dic-2026 humanizar y bajar la
 * similitud sirven para CUALQUIER documento: el Word de otro tema se trabaja,
 * con un aviso de que no va a las fases, y no deja alerta.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

// ── Lo que cada prueba ajusta ─────────────────────────────────────────────
let proyecto = null;
let documentoSubido = null;
const alertas = [];
const usos = [];
const guardados = [];

sustituir('../src/lib/prisma', {
  licenseAlert: {
    findFirst: async ({ where }) =>
      alertas.find((a) => a.licenseId === where.licenseId && a.kind === where.kind) ?? null,
    create: async ({ data }) => {
      alertas.push(data);
      return data;
    },
  },
});

const CATALOGO = [
  { code: 'tema-y-delimitacion', displayName: '1 · Tema y delimitación' },
  { code: 'marco-teorico', displayName: '3 · Capítulo II · Marco teórico' },
  { code: 'humanizador', displayName: 'Humanizador académico' },
];

sustituir('../src/modules/skills/skill.service', {
  findByCode: async (code) => {
    const s = CATALOGO.find((x) => x.code === code);
    return s ? { ...s, active: true, productCodes: [] } : null;
  },
  perteneceAlGrupo: () => true,
  listCatalog: async () => CATALOGO,
});
sustituir('../src/modules/projects/project.repository', { buscar: async () => proyecto });
sustituir('../src/modules/licensing/license.service', {
  recordUsage: async (u) => {
    usos.push(u);
  },
  reserveLimits: async () => ({ permitido: true, reserva: {} }),
  releaseLimits: async () => {},
});
sustituir('../src/modules/projects/documento.service', {
  aviso: async () => null,
  fichaDe: async () => null,
  textoParaElTema: async () => documentoSubido,
  ver: async () => (documentoSubido ? { nombre: documentoSubido.nombre, lineas: [], total: 1, primero: 1, ultimo: 1, citados: 0, humanizados: 0, norma: { familia: 'autor', elegida: true, nombre: 'APA 7' }, enRojo: 0, siguiente: null } : null),
});
sustituir('../src/modules/projects/project.consejos', { consejoPara: async () => null });
sustituir('../src/modules/projects/project.service', {
  esApoyo: (nombre) => !/^\s*(\d|fase\s)/i.test(nombre ?? ''),
  guardarAvance: async (entrada) => {
    guardados.push(entrada);
    return { etapa: null, camposGuardados: [] };
  },
  enlaceDelWord: async () => null,
});

const rutaMcp = require.resolve('@modelcontextprotocol/server');
const mcpReal = require('@modelcontextprotocol/server');
let registradas = new Map();
require.cache[rutaMcp] = {
  id: rutaMcp,
  filename: rutaMcp,
  loaded: true,
  exports: {
    fromJsonSchema: mcpReal.fromJsonSchema,
    McpServer: class {
      registerTool(nombre, config, manejador) {
        registradas.set(nombre, { config, manejador });
      }
    },
  },
};

const tema = require('../src/modules/licensing/license.tema');
const { construirServidor } = require('../src/modules/mcp/mcp.tools');

const TEMA = 'Motivación y rendimiento académico en estudiantes de una universidad de Lima, 2025';
const CON_TRABAJO = [{ skillCode: 'marco-teorico', palabras: 3000, estado: 'EN_CURSO' }];

function servidor(licencia = {}) {
  registradas = new Map();
  alertas.length = 0;
  usos.length = 0;
  guardados.length = 0;
  construirServidor({
    id: 'lic1',
    productCode: 'METODO_TESIS',
    user: { id: 'u1' },
    delivery: 'SKILLS',
    ...licencia,
  });
}

async function llamar(nombre, argumentos = {}) {
  const respuesta = await registradas.get(nombre).manejador(argumentos);
  return respuesta.content.map((c) => c.text).join('\n');
}

// ── La comparación ─────────────────────────────────────────────────────────

test('el mismo tema dicho de otra forma es el mismo', () => {
  assert.equal(tema.comparar(TEMA, 'La motivación y el rendimiento de universitarios limeños').mismo, true);
  assert.equal(
    tema.comparar(TEMA, 'Motivación académica y desempeño académico en estudiantes de Lima').mismo,
    true,
    'cambiar una variable conserva la otra',
  );
  assert.equal(tema.comparar('Ansiedad', 'Ansiedad en adolescentes de Huancayo').mismo, true);
});

test('otra investigación de la misma universidad y ciudad es otro tema', () => {
  const otro = 'Gestión de inventarios y rentabilidad de una empresa ferretera de Lima, 2025';
  assert.equal(tema.comparar(TEMA, otro).mismo, false);
  assert.equal(
    tema.comparar(TEMA, 'Clima laboral y satisfacción en trabajadores de una universidad de Lima').mismo,
    false,
    'universidad, Lima y estudiantes no cuentan: los trae cualquier tesis',
  );
});

test('sin palabras que digan algo no se juzga, y se deja pasar', () => {
  const r = tema.comparar(TEMA, 'mi tesis');
  assert.equal(r.mismo, true);
  assert.equal(r.sePuedeJuzgar, false);
});

test('un documento es del tema si trae la mitad de sus palabras', () => {
  const marco = 'La motivación intrínseca influye en el rendimiento. Según Deci (2000), la motivación…';
  assert.equal(tema.documentoEsDelTema(TEMA, marco).mismo, true);
  const ajeno = 'El inventario de la ferretería se controla con el método ABC y la rentabilidad sube.';
  assert.equal(tema.documentoEsDelTema(TEMA, ajeno).mismo, false);
});

test('a quién se le aplica', () => {
  assert.equal(tema.aplica({ productCode: 'METODO_TESIS', user: {} }), true);
  assert.equal(tema.aplica({ productCode: 'TSP_METODO', user: {} }), true);
  assert.equal(tema.aplica({ productCode: 'ARTICULOS_REVIEW', user: {} }), true);
  assert.equal(tema.aplica({ productCode: 'HUMANIZADOR_ACADEMICO', user: {} }), false);
  assert.equal(tema.aplica({ productCode: 'INFORME_CURSO', user: {} }), false);
  assert.equal(tema.aplica({ productCode: 'SESIONES_SUPERIOR', user: {} }), false);
  assert.equal(tema.aplica({ productCode: 'TALLER_INVESTIGADOR', user: {} }), false);
  assert.equal(tema.aplica({ productCode: 'METODO_TESIS', user: { role: 'ADMIN' } }), false);
  assert.equal(tema.aplica({ productCode: 'METODO_TESIS', user: { acostaiaId: 'x' } }), false);
  assert.equal(
    tema.aplica({ productCode: 'METODO_TESIS', acostaiaDeId: 'l0', user: { acostaiaId: 'x' } }),
    true,
    'el conector de AcostaIA atado a una compra sigue la regla de la compra',
  );
});

// ── redactar ───────────────────────────────────────────────────────────────

const PASO = /La redacción todavía no está activada/;

test('la fase del tema sale aunque no haya nada guardado', async () => {
  proyecto = null;
  servidor();
  assert.match(await llamar('redactar', { capitulo: 'tema-y-delimitacion', mensaje: 'hola' }), PASO);
});

test('sin tema guardado, otra fase no se entrega ni se cobra', async () => {
  proyecto = null;
  servidor();
  const texto = await llamar('redactar', { capitulo: 'marco-teorico', mensaje: 'empecemos', tema: TEMA });
  assert.match(texto, /HACE FALTA EL TEMA/);
  assert.doesNotMatch(texto, PASO);
  assert.equal(usos.at(-1).ok, false);
});

test('el humanizador sale sin tema guardado y con cualquier tema (6-dic-2026)', async () => {
  proyecto = { tema: null, stages: [] };
  servidor();
  assert.match(await llamar('redactar', { capitulo: 'humanizador', mensaje: 'humaniza' }), PASO);

  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  const texto = await llamar('redactar', {
    capitulo: 'humanizador',
    mensaje: 'humaniza mi otro trabajo',
    tema: 'Gestión de inventarios y rentabilidad en una ferretería de Trujillo',
  });
  assert.match(texto, PASO);
  assert.equal(alertas.length, 0);
});

test('qué herramientas sirven para cualquier documento', () => {
  assert.equal(tema.esDeCualquierDocumento({ code: 'humanizador', displayName: 'Humanizador académico' }), true);
  assert.equal(tema.esDeCualquierDocumento({ code: 'bajar-similitud', displayName: 'Bajar la similitud' }), true);
  assert.equal(tema.esDeCualquierDocumento({ code: 'marco-teorico', displayName: '3 · Marco teórico' }), false);
});

test('con tema guardado y el mismo tema, se entrega', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  const texto = await llamar('redactar', {
    capitulo: 'marco-teorico',
    mensaje: 'sigamos',
    tema: 'motivación y rendimiento académico',
  });
  assert.match(texto, PASO);
  assert.equal(alertas.length, 0);
});

test('con tema guardado y sin decir el tema, se pide', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  assert.match(await llamar('redactar', { capitulo: 'marco-teorico', mensaje: 'sigamos' }), /Falta "tema"/);
});

test('otro tema no se entrega y deja la alerta OTRO_TEMA', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  const texto = await llamar('redactar', {
    capitulo: 'marco-teorico',
    mensaje: 'mi tesis de inventarios',
    tema: 'Gestión de inventarios y rentabilidad en una ferretería de Trujillo',
  });
  assert.match(texto, /UNA SOLA INVESTIGACIÓN/);
  assert.match(texto, /Empezar de cero/);
  assert.equal(alertas.length, 1);
  assert.equal(alertas[0].kind, 'OTRO_TEMA');
  assert.equal(alertas[0].level, 'ALERTA');

  await llamar('redactar', { capitulo: 'marco-teorico', mensaje: 'otra vez', tema: 'Inventarios en ferreterías' });
  assert.equal(alertas.length, 1, 'una alerta al día, no una por llamada');
});

test('con varias tesis no se alerta: se ofrece elegir', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor({ variasTesis: true });
  const texto = await llamar('redactar', {
    capitulo: 'marco-teorico',
    mensaje: 'la otra',
    tema: 'Gestión de inventarios y rentabilidad en una ferretería',
  });
  assert.match(texto, /elegir_proyecto/);
  assert.equal(alertas.length, 0);
});

test('el Humanizador suelto y el administrador no cambian', async () => {
  proyecto = null;
  servidor({ productCode: 'HUMANIZADOR_ACADEMICO' });
  assert.match(await llamar('redactar', { capitulo: 'marco-teorico', mensaje: 'x' }), PASO);
  servidor({ user: { id: 'u1', role: 'ADMIN' } });
  assert.match(await llamar('redactar', { capitulo: 'marco-teorico', mensaje: 'x' }), PASO);
});

// ── guardar_avance ─────────────────────────────────────────────────────────

test('sin trabajo guardado el tema se cambia libre', async () => {
  proyecto = { tema: TEMA, stages: [{ skillCode: 'tema-y-delimitacion', palabras: 0, estado: 'EN_CURSO' }] };
  servidor();
  await llamar('guardar_avance', { tema: 'Inventarios y rentabilidad en ferreterías' });
  assert.equal(guardados.at(-1).tema, 'Inventarios y rentabilidad en ferreterías');
});

test('con trabajo guardado, otro tema no se guarda pero lo demás sí', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  const texto = await llamar('guardar_avance', {
    tema: 'Inventarios y rentabilidad en ferreterías',
    universidad: 'UCV',
  });
  assert.match(texto, /NO se cambió el tema/);
  assert.equal(guardados.at(-1).tema, undefined);
  assert.equal(guardados.at(-1).universidad, 'UCV');
  assert.equal(alertas.length, 1);
});

test('con trabajo guardado, ajustar el mismo título sí se guarda', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  servidor();
  await llamar('guardar_avance', { tema: 'Motivación académica y rendimiento académico en universitarios' });
  assert.match(guardados.at(-1).tema, /Motivación académica/);
  assert.equal(alertas.length, 0);
});

// ── El Word subido ────────────────────────────────────────────────────────

test('el Word de otro tema se humaniza, con aviso de que no va a las fases', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  documentoSubido = { nombre: 'tesis-pepe.docx', texto: 'Inventario, ferretería, método ABC, rentabilidad.' };
  servidor();
  const texto = await llamar('ver_mi_documento', {});
  assert.match(texto, /es otro documento, distinto de su tesis/);
  assert.match(texto, /NO hay ningún bloqueo/);
  assert.match(texto, /humanizar_mi_documento/);
  assert.match(texto, /Documento: «tesis-pepe.docx»/);
  assert.equal(alertas.length, 0);
});

test('al subir un Word de otro tema no pasa a las fases', () => {
  const ajeno = 'Inventario, ferretería, método ABC, rentabilidad.';
  const conTema = { tema: TEMA };
  assert.equal(tema.subidaDeOtroTema({ productCode: 'METODO_TESIS', proyecto: conTema, textoDocumento: ajeno }), true);
  assert.equal(
    tema.subidaDeOtroTema({ productCode: 'METODO_TESIS', proyecto: conTema, textoDocumento: 'La motivación y el rendimiento académico…' }),
    false,
  );
  assert.equal(tema.subidaDeOtroTema({ productCode: 'METODO_TESIS', proyecto: { tema: null }, textoDocumento: ajeno }), false);
  assert.equal(tema.subidaDeOtroTema({ productCode: 'HUMANIZADOR_ACADEMICO', proyecto: conTema, textoDocumento: ajeno }), false);
});

test('el Word de su tema sí, y sin tema guardado se pide tomarlo de ahí', async () => {
  proyecto = { tema: TEMA, stages: CON_TRABAJO };
  documentoSubido = { nombre: 'mi-avance.docx', texto: 'La motivación y el rendimiento académico…' };
  servidor();
  assert.match(await llamar('ver_mi_documento', {}), /Documento: «mi-avance.docx»/);

  proyecto = { tema: null, stages: [] };
  servidor();
  assert.match(await llamar('ver_mi_documento', {}), /TODAVÍA NO TIENE TEMA GUARDADO/);
  documentoSubido = null;
});
