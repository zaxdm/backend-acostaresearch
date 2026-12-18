'use strict';

/**
 * El recorrido entero del documento subido, sin base ni disco: subir, leer por
 * tandas, guardar las marcas de Claude y descargarlo citado.
 *
 * Lo que importa aquí es lo que rechaza: un párrafo con una palabra cambiada,
 * una clave que no es de ninguna fuente suya, un método sin licencia.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const AdmZip = require('adm-zip');

function sustituir(ruta, exports) {
  const id = require.resolve(path.join(__dirname, ruta));
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

const PROYECTO = { id: 'p1', productCode: 'METODO', estiloCitas: 'apa', idiomaCitas: 'es-ES' };
let proyecto = null;
let conLicencia = ['METODO'];

sustituir('../src/modules/projects/project.repository', {
  buscar: async () => proyecto,
  productosConLicencia: async () => conLicencia,
  asegurar: async () => {
    proyecto = { ...PROYECTO };
    return proyecto;
  },
});

const disco = new Map();
sustituir('../src/modules/projects/project.storage', {
  guardarDocumento: async (id, buffer, ficha) => {
    disco.set(`${id}:original`, buffer);
    disco.set(`${id}:ficha`, ficha);
  },
  leerDocumento: async (id) => disco.get(`${id}:original`) ?? null,
  leerFichaDeDocumento: async (id) => disco.get(`${id}:ficha`) ?? null,
  leerCitasDeDocumento: async (id) => ({ ...(disco.get(`${id}:citas`) ?? {}) }),
  guardarCitasDeDocumento: async (id, citados) => disco.set(`${id}:citas`, citados),
  leerReescritosDeDocumento: async (id) => ({ ...(disco.get(`${id}:reescritos`) ?? {}) }),
  guardarReescritosDeDocumento: async (id, reescritos) => disco.set(`${id}:reescritos`, reescritos),
  leerReporteIaDeDocumento: async (id) => disco.get(`${id}:reporteIa`) ?? null,
  guardarReporteIaDeDocumento: async (id, reporte) => disco.set(`${id}:reporteIa`, reporte),
  leerHistorialIa: async (id) => disco.get(`${id}:historialIa`) ?? [],
  guardarEnHistorialIa: async (id, reporte, { soloExistente = false } = {}) => {
    const anteriores = disco.get(`${id}:historialIa`) ?? [];
    const clave = (r) => r.id ?? r.subidoAt;
    const posicion = anteriores.findIndex((r) => clave(r) === clave(reporte));
    if (soloExistente && posicion < 0) return;
    if (posicion >= 0) anteriores[posicion] = reporte;
    else anteriores.push(reporte);
    disco.set(`${id}:historialIa`, anteriores.slice(-10));
  },
  leerControlIa: async (id) => structuredClone(disco.get(`${id}:controlIa`) ?? {}),
  guardarControlIa: async (id, estado) => disco.set(`${id}:controlIa`, structuredClone(estado)),
  leerReporteSimilitud: async (id) => disco.get(`${id}:reporteSimilitud`) ?? null,
  guardarReporteSimilitud: async (id, reporte) => disco.set(`${id}:reporteSimilitud`, reporte),
  borrarReporteSimilitud: async (id) => disco.delete(`${id}:reporteSimilitud`),
  leerObservaciones: async (id) => disco.get(`${id}:observaciones`) ?? null,
  guardarObservaciones: async (id, o) => disco.set(`${id}:observaciones`, o),
  leerVoz: async (id) => disco.get(`${id}:voz`) ?? null,
  guardarVoz: async (id, v) => disco.set(`${id}:voz`, v),
  borrarDocumento: async (id) =>
    ['original', 'ficha', 'citas', 'reescritos', 'reporteIa'].map((q) => disco.delete(`${id}:${q}`)).some(Boolean),
});

const FUENTE = {
  ref: 'AR11111111',
  itemType: 'journalArticle',
  title: 'Dropout from higher education',
  authors: 'Tinto, V.',
  year: 1975,
  source: 'Review of Educational Research',
};
sustituir('../src/modules/references/reference.service', {
  porClaves: async (claves) => (claves.includes(FUENTE.ref) ? [FUENTE] : []),
});

// Huella IA (11-dic-2026): apagada salvo en su prueba; ahí se le dice qué probabilidad da a cada texto.
const huellaFalsa = { activa: false, pedidos: [], probabilidad: () => 0 };
sustituir('../src/modules/huella/huella.parrafos', {
  configurado: () => huellaFalsa.activa,
  puntuar: async (parrafos) => {
    huellaFalsa.pedidos.push(...parrafos);
    return { p: parrafos.map((x) => huellaFalsa.probabilidad(x.texto)), cuenta: 0.9 };
  },
});

const servicio = require('../src/modules/projects/documento.service');
const documento = require('../src/modules/projects/project.documento');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
function docx(parrafos) {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  const cuerpo = parrafos.map((t) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`).join('');
  zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body>${cuerpo}<w:sectPr/></w:body></w:document>`));
  return zip.toBuffer();
}

test.beforeEach(() => {
  proyecto = null;
  conLicencia = ['METODO'];
  disco.clear();
});

async function prepararRonda(cantidad = 20, sinHumanizar = 0) {
  const originales = Array.from({ length: cantidad + sinHumanizar }, (_, i) =>
    `Territorio${String.fromCharCode(97 + i)} recoge las experiencias de las familias del barrio durante el trabajo de campo. ` +
    'Sus vecinos relatan los problemas de acceso. Las visitas permiten entender sus dificultades cotidianas.');
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(originales), nombre: 'ronda.docx' });
  const previos = Object.fromEntries(originales.slice(0, cantidad).map((original, i) => [i + 1, {
    original, texto: original.replace('recoge', 'reúne'), // JSON antiguo, sin at ni campos de ronda.
  }]));
  disco.set('p1:reescritos', previos);
  return originales;
}

async function subirIaFalso(porcentaje = 73, limpios = new Set()) {
  const reporteIa = require('../src/modules/projects/project.reporte-ia');
  const textos = documento.leer(disco.get('p1:original')).map((p) => disco.get('p1:reescritos')?.[p.id]?.texto ?? p.texto);
  const palabras = textos.map((t) => t.split(/\s+/).map(reporteIa.normalizar).filter(Boolean));
  const anterior = reporteIa.leer;
  reporteIa.leer = async () => ({ tipo: 'ia', fuente: 'turnitin', porcentaje,
    palabras: palabras.flat().join(' '), ia: palabras.map((xs, i) => (limpios.has(i + 1) ? '0' : '1').repeat(xs.length)).join('') });
  try {
    return await servicio.subirReporte({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-'), nombre: 'ia.pdf' });
  } finally { reporteIa.leer = anterior; }
}

const verIa = (extra = {}) => servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'ia', ...extra });

test('corrección 1: otro Word reinicia la prueba, resultado e indicación de texto genérico', async () => {
  await prepararRonda(); await subirIaFalso(); await verIa();
  const estado = disco.get('p1:controlIa');
  estado.resultado = { reporte: 'anterior', exito: false, total: 10, limpios: 0 };
  const otros = Array.from({ length: 15 }, (_, i) => `Paisaje${String.fromCharCode(97 + i)} presenta una diversidad de cultivos que requiere estudiar las condiciones de trabajo de sus agricultores.`);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(otros), nombre: 'otro.docx' });
  const nuevoEstado = disco.get('p1:controlIa');
  assert.equal(nuevoEstado.prueba, undefined);
  assert.equal(nuevoEstado.resultado, undefined);
  assert.equal(nuevoEstado.genericoAvisado, undefined);
  assert.equal(typeof nuevoEstado.huellaDocumento, 'string');
  await subirIaFalso();
  const r = await verIa();
  assert.equal(r.avisoGenerico, true);
  assert.equal(r.lineas, undefined);
  assert.equal(r.pruebaIa, undefined);
});

test('corrección 1: el mismo trabajo conserva la prueba al heredar entradas con ids distintos', async () => {
  const originales = await prepararRonda(25);
  await subirIaFalso(); await verIa(); await guardarPrueba(originales);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Apartado previo.', ...originales]), nombre: 'revision.docx' });
  await subirIaFalso(60, new Set([2, 3, 4, 5, 6]));
  const r = await verIa();
  assert.equal(r.pruebaIa.fase, 'liberada');
  assert.equal(r.pruebaIa.limpios, 5);
  assert.equal(r.lineas.length, 20);
  assert.equal(r.avisoGenerico, false);
});

test('corrección 2: saltar el único pendiente de la prueba pide medir y no vuelve a entregarlo', async () => {
  const originales = await prepararRonda();
  await subirIaFalso(); await verIa();
  const cambios = originales.slice(0, 9).map((texto, i) => ({ p: i + 1, texto: texto.replace('recoge', 'registra') }));
  assert.equal((await servicio.humanizar('u1', 'METODO', cambios)).guardados, 9);
  const r = await verIa({ saltar: [10] });
  assert.equal(r.pruebaIa.fase, 'medir');
  assert.equal(r.lineas.length, 0);
  assert.equal((await verIa()).pruebaIa.fase, 'medir');
});

test('corrección 5: añadir id a un reporte antiguo conserva lo rehecho después según su fecha', async () => {
  await prepararRonda(1); await subirIaFalso();
  const reporte = disco.get('p1:reporteIa');
  delete reporte.id; delete reporte.marcasDocumento; delete reporte.humanizadosAntes;
  reporte.subidoAt = '2020-01-01T00:00:00.000Z';
  disco.get('p1:reescritos')[1].at = '2021-01-01T00:00:00.000Z';
  await verIa();
  assert.equal((await servicio.humanizar('u1', 'METODO', [], [])).marcadosPendientes, 0);
  assert.equal((await verIa()).lineas.length, 0);
});

test('corrección 6: parrafosMarcados no deja una línea vacía entre bloqueados y return', () => {
  const codigo = require('node:fs').readFileSync(require.resolve('../src/modules/projects/documento.service'), 'utf8');
  const funcion = codigo.slice(codigo.indexOf('function parrafosMarcados('), codigo.indexOf('async function fichaDelPanel('));
  assert.doesNotMatch(funcion, /const bloqueados = reescritura\.bloqueados\(buffer\);\r?\n\s*\r?\n\s*return/);
});

test('la cola del documento termina al alternar subida, lectura, reporte y guardado', { timeout: 5000 }, async () => {
  const originales = await prepararRonda(1);
  await Promise.all([
    servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(originales), nombre: 'mismo.docx' }),
    verIa(),
    servicio.humanizar('u1', 'METODO', [{ p: 1, texto: originales[0].replace('recoge', 'registra') }]),
  ]);
  await subirIaFalso();
  assert.equal((await verIa()).tipoReporte, 'ia');
});

test('prueba previa: 19 rehechos salen como siempre; con 20 solo diez consecutivos y los nunca humanizados', async () => {
  await prepararRonda(19);
  await subirIaFalso();
  assert.equal((await verIa()).lineas.length, 19);
  disco.clear(); proyecto = null;
  await prepararRonda(20, 2);
  await subirIaFalso();
  const r = await verIa();
  assert.deepEqual(r.pruebaIa.ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(r.lineas.length, 12);
  assert.equal(r.lineas.filter((l) => l.includes('[prueba de reescritura]')).length, 10);
  assert.deepEqual((await verIa()).pruebaIa.ids, r.pruebaIa.ids);
});

async function guardarPrueba(originales) {
  const cambios = originales.slice(0, 10).map((t, i) => ({ p: i + 1, texto: t.replace('recoge', 'registra').replace('Sus vecinos relatan', 'Los vecinos cuentan') }));
  const a = await servicio.humanizar('u1', 'METODO', cambios.slice(0, 5));
  const b = await servicio.humanizar('u1', 'METODO', cambios.slice(5));
  assert.equal(a.guardados + b.guardados, 10, JSON.stringify([a.rechazados, b.rechazados]));
  return { a, b, cambios };
}

test('dos guardados seguidos conservan la prueba, esperan medir y con exactamente la mitad limpia liberan el resto', async () => {
  const originales = await prepararRonda();
  await subirIaFalso();
  await verIa();
  const { b, cambios } = await guardarPrueba(originales);
  assert.equal(b.pruebaIa.fase, 'medir');
  assert.equal((await verIa()).lineas.length, 0);
  const ronda = disco.get('p1:reporteIa').id;
  assert.ok(Object.values(disco.get('p1:reescritos')).slice(0, 10).every((r) => r.pruebaIa === ronda));
  // Volver a guardar una entrada no borra su pertenencia a la prueba.
  await servicio.humanizar('u1', 'METODO', cambios.slice(0, 1));
  assert.equal((await verIa()).pruebaIa.fase, 'medir');
  await subirIaFalso(50, new Set([1, 2, 3, 4, 5]));
  const nuevo = await verIa();
  assert.equal(nuevo.pruebaIa.fase, 'liberada');
  assert.equal(nuevo.lineas.length, 15);
  assert.deepEqual(nuevo.rondasIa, [73, 50]);
});

test('con menos de la mitad limpia pide material, permite insistir y recuerda la decisión', async () => {
  const originales = await prepararRonda(25);
  await subirIaFalso(); await verIa(); await guardarPrueba(originales);
  await subirIaFalso(76, new Set([1, 2, 3, 4]));
  const fallida = await verIa();
  assert.equal(fallida.pruebaIa.fase, 'material');
  assert.equal(fallida.lineas.length, 0);
  assert.equal((await verIa({ insistir: true })).lineas.length, 21);
  assert.equal((await verIa()).lineas.length, 21);
});

async function prepararGenerico() {
  const originales = await prepararRonda(20);
  disco.set('p1:reescritos', {});
  return originales;
}

function comprobarPausa(r) {
  assert.equal(r.avisoGenerico, true);
  for (const campo of ['lineas', 'voz', 'pruebaIa', 'rondasIa']) assert.equal(r[campo], undefined, campo);
}

for (const reporte of ['ia', 'todo']) {
  const ver = (extra = {}) => servicio.ver('u1', 'METODO', { soloMarcados: true, reporte, ...extra });
  test(`texto genérico en ${reporte}: pausa sola, se repite e ignora sinMaterial en la primera llamada`, async () => {
    await prepararGenerico();
    await subirIaFalso();
    disco.set('p1:voz', { parrafos: ['Esta voz no debe salir durante la pausa.'] });
    const estado = structuredClone(disco.get('p1:controlIa'));
    comprobarPausa(await ver({ sinMaterial: true, insistir: true, saltar: [1] }));
    comprobarPausa(await ver());
    comprobarPausa(await ver());
    assert.deepEqual(disco.get('p1:controlIa'), { ...estado, genericoPausaMostrada: true });
  });

  test(`texto genérico en ${reporte}: sinMaterial en la segunda libera y persiste entre ia y todo`, async () => {
    await prepararGenerico(); await subirIaFalso();
    comprobarPausa(await ver());
    const r = await ver({ sinMaterial: true });
    assert.equal(r.avisoGenerico, false);
    assert.equal(r.lineas.length, 20);
    assert.equal(disco.get('p1:controlIa').sinMaterial, true);
    assert.equal((await ver()).lineas.length, 20);
    assert.equal((await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: reporte === 'ia' ? 'todo' : 'ia' })).lineas.length, 20);
  });

  test(`texto genérico en ${reporte}: estado antiguo avisado y documento ya humanizado no pausan`, async () => {
    await prepararGenerico(); await subirIaFalso();
    disco.get('p1:controlIa').genericoAvisado = true;
    assert.equal((await ver()).lineas.length, 20);
    delete disco.get('p1:controlIa').genericoAvisado;
    disco.set('p1:reescritos', { 1: { original: 'Anterior', texto: 'Ya humanizado' } });
    assert.equal((await ver()).avisoGenerico, false);
    assert.equal(disco.get('p1:controlIa').genericoPausaMostrada, undefined);
  });

  test(`texto con datos en ${reporte} no pausa`, async () => {
    const originales = await prepararGenerico();
    await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(originales.map((t) => `${t} En 2024.`)), nombre: 'datos.docx' });
    await subirIaFalso();
    assert.equal((await ver()).lineas.length, 20);
    assert.equal(disco.get('p1:controlIa').genericoPausaMostrada, undefined);
  });
}

test('la pausa de ia no reserva prueba ni modifica modo, resultado, insistencia o reporte antiguo', async () => {
  await prepararGenerico(); await subirIaFalso();
  const reporte = disco.get('p1:reporteIa');
  delete reporte.marcasDocumento; delete reporte.huellaDocumento;
  reporte.humanizadosAntes = Array.from({ length: 20 }, (_, i) => i + 1);
  const previo = structuredClone(reporte);
  const estado = { ...disco.get('p1:controlIa'), modo: 'todo', insistido: 'anterior', resultado: { reporte: 'anterior' } };
  disco.set('p1:controlIa', estado);
  comprobarPausa(await verIa({ insistir: true, saltar: [1] }));
  assert.deepEqual(disco.get('p1:controlIa'), { ...estado, genericoPausaMostrada: true });
  assert.deepEqual(disco.get('p1:reporteIa'), previo);
});

test('rojo, similitud y lectura del documento genérico no muestran ni registran la pausa', async () => {
  const originales = await prepararGenerico();
  const conRojo = new AdmZip(docx(originales));
  conRojo.updateFile('word/document.xml', Buffer.from(conRojo.readAsText('word/document.xml').replaceAll('<w:r>', '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr>')));
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: conRojo.toBuffer(), nombre: 'rojo.docx' });
  const previo = structuredClone(disco.get('p1:controlIa'));
  for (const reporte of ['rojo', 'similitud', 'ia']) {
    const r = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte, sinMaterial: true });
    assert.equal(r.avisoGenerico, undefined);
    assert.equal(r.lineas.length, 20);
    if (reporte === 'ia') assert.equal(r.tipoReporte, 'rojo');
  }
  assert.equal((await servicio.ver('u1', 'METODO')).lineas.length, 20);
  assert.deepEqual(disco.get('p1:controlIa'), previo);
});

test('otra versión con datos resuelve la pausa; otro Word genérico vuelve a preguntar por prudencia', async () => {
  const originales = await prepararGenerico();
  comprobarPausa(await verIa()); // Sin reporte ni rojo, ia trabaja todo.
  await verIa({ sinMaterial: true });
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: disco.get('p1:original'), nombre: 'mismo.docx' });
  assert.equal(disco.get('p1:controlIa').sinMaterial, true);
  assert.equal((await verIa()).lineas.length, 20);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(originales.map((t) => `${t} En 2024.`)), nombre: 'datos.docx' });
  assert.equal((await verIa()).lineas.length, 20);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(originales.map((t) => t.replace('familias', 'personas'))), nombre: 'otro.docx' });
  comprobarPausa(await verIa({ sinMaterial: true }));
  assert.equal(disco.get('p1:controlIa').sinMaterial, undefined);
});

test('sinMaterial se conserva en la versión que hereda reescrituras del mismo trabajo', async () => {
  const originales = await prepararGenerico();
  comprobarPausa(await verIa());
  await verIa({ sinMaterial: true });
  disco.set('p1:reescritos', { 1: { original: originales[0], texto: originales[0].replace('recoge', 'reúne') } });
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Apartado nuevo.', ...originales]), nombre: 'revision.docx' });
  assert.equal(disco.get('p1:controlIa').sinMaterial, true);
  assert.equal((await verIa()).avisoGenerico, false);
});

test('la decisión sin material de un proyecto no se hereda en otro proyecto', async () => {
  const originales = await prepararGenerico();
  comprobarPausa(await verIa()); await verIa({ sinMaterial: true });
  proyecto = { ...PROYECTO, id: 'p2' };
  await servicio.subir({ userId: 'u2', productCode: 'METODO', buffer: docx(originales), nombre: 'otro-proyecto.docx' });
  comprobarPausa(await servicio.ver('u2', 'METODO', { soloMarcados: true, reporte: 'todo', sinMaterial: true }));
  assert.equal(disco.get('p2:controlIa').sinMaterial, undefined);
  assert.equal(disco.get('p1:controlIa').sinMaterial, true);
});

test('ver_mi_documento puede leer lo marcado de un Word genérico sin activar la pausa', async () => {
  await prepararGenerico();
  const previo = structuredClone(disco.get('p1:controlIa'));
  const r = await servicio.ver('u1', 'METODO', { soloMarcados: true, pausarGenerico: false });
  assert.equal(r.lineas.length, 20);
  assert.equal(r.avisoGenerico, false);
  assert.deepEqual(disco.get('p1:controlIa'), previo);
});

test('si falla el historial la subida de IA sigue y conserva su reporte vigente', async () => {
  await prepararRonda(1);
  const almacen = require('../src/modules/projects/project.storage');
  const anterior = almacen.guardarEnHistorialIa;
  almacen.guardarEnHistorialIa = async () => { throw new Error('disco del historial lleno'); };
  try {
    assert.equal((await subirIaFalso(93)).porcentaje, 93);
    assert.equal(disco.get('p1:reporteIa').porcentaje, 93);
  } finally { almacen.guardarEnHistorialIa = anterior; }
});

test('el OCR conserva sus palabras al terminar aunque otra subida ya sea el vigente', async () => {
  await prepararRonda(1);
  const lector = require('../src/modules/projects/project.reporte-ia');
  const anterior = lector.leer;
  let terminar;
  let iniciado;
  const inicio = new Promise((resolve) => { iniciado = resolve; });
  lector.leer = async (buffer, opciones) => {
    if (opciones?.ocr) { iniciado(); return new Promise((resolve) => { terminar = resolve; }); }
    return { tipo: 'ia', fuente: 'turnitin', porcentaje: 93, porLeer: true };
  };
  try {
    await servicio.subirReporte({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-'), nombre: 'fotos.pdf' });
    await inicio;
    lector.leer = anterior;
    await subirIaFalso(76);
    terminar({ palabras: 'las palabras recuperadas del reporte anterior', ia: '1111111' });
    for (let i = 0; i < 30 && disco.get('p1:historialIa')[0].leyendo; i += 1) {
      await new Promise(setImmediate);
    }
    assert.equal(disco.get('p1:reporteIa').porcentaje, 76);
    const historial = disco.get('p1:historialIa');
    assert.deepEqual(historial.map((r) => r.porcentaje), [93, 76]);
    assert.equal(historial[0].leyendo, undefined);
    assert.equal(historial[0].palabras, 'las palabras recuperadas del reporte anterior');
  } finally { lector.leer = anterior; }
});

test('un reporte antiguo con fuente y sin campos nuevos entra en la prueba; saltar no reserva otra ventana', async () => {
  await prepararRonda();
  await subirIaFalso();
  const r = disco.get('p1:reporteIa');
  delete r.id; delete r.marcasDocumento; delete r.humanizadosAntes;
  const primera = await verIa();
  assert.equal(primera.pruebaIa.ids.length, 10);
  assert.equal((await verIa({ desde: 11 })).lineas.length, 0);
  assert.deepEqual((await verIa()).pruebaIa.ids, primera.pruebaIa.ids);
});

test('el aviso genérico cuenta las citas AR guardadas sobre el Word', async () => {
  await prepararGenerico();
  disco.set('p1:citas', { 1: 'Texto con fuente [AR11111111].', 2: 'Texto con fuente [AR11111111].' });
  assert.equal((await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'todo' })).avisoGenerico, false);
});

test('al terminar OCR actualiza también el historial del vigente, sin duplicar la ronda', async () => {
  await prepararRonda(1);
  const lector = require('../src/modules/projects/project.reporte-ia');
  const anterior = lector.leer;
  lector.leer = async (buffer, opciones) => opciones?.ocr
    ? { palabras: 'texto recuperado por el OCR', ia: '11111' }
    : { tipo: 'ia', fuente: 'turnitin', porcentaje: 73, porLeer: true };
  try {
    await servicio.subirReporte({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-'), nombre: 'fotos.pdf' });
    for (let i = 0; i < 30 && disco.get('p1:reporteIa').leyendo; i += 1) await new Promise(setImmediate);
    assert.equal(disco.get('p1:reporteIa').palabras, 'texto recuperado por el OCR');
    const historial = disco.get('p1:historialIa');
    assert.equal(historial.length, 1);
    assert.equal(historial[0].leyendo, undefined);
    assert.equal(historial[0].palabras, 'texto recuperado por el OCR');
  } finally { lector.leer = anterior; }
});

test('una prueba de IA no cambia el guardado en todo ni rojo', async () => {
  const originales = await prepararRonda();
  await subirIaFalso(); await verIa();
  for (const reporte of ['todo', 'rojo']) {
    await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte });
    const r = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: originales[0].replace('recoge', 'registra') }]);
    assert.equal(r.guardados, 1);
    assert.ok(!r.pruebaIa);
  }
});

test('al cambiar el Word no reutiliza el mapa de números de párrafo del reporte anterior', async () => {
  const originales = await prepararRonda(1);
  await subirIaFalso();
  const antes = disco.get('p1:reporteIa').huellaDocumento;
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Un título ajeno delante.', ...originales]), nombre: 'ronda.docx' });
  const leido = await verIa();
  assert.notEqual(disco.get('p1:reporteIa').huellaDocumento, antes);
  assert.equal(leido.lineas.length, 1);
  assert.ok(leido.lineas.every((l) => l.startsWith('¶2 ')));
});

test('sin licencia del método no se sube nada', async () => {
  conLicencia = [];
  const r = await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.']), nombre: 'tesis.docx' });
  assert.equal(r, null);
  assert.equal(disco.size, 0);
});

test('recién subido se descarga tal cual, aunque la norma sea de notas al pie', async () => {
  const original = docx(['La deserción universitaria crece.']);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: original, nombre: 'Mi tesis.docx' });
  proyecto.estiloCitas = 'chicago-notes-bibliography';

  const guardado = await servicio.armar('u1', 'METODO');
  assert.ok(guardado.buffer.equals(original));
  assert.match(guardado.nombreArchivo, /^mi-tesis-guardado-\d{4}-\d{2}-\d{2}\.docx$/);
});

test('el rechazo de notas al pie conserva su clase al volver del worker', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Una idea.']), nombre: 'tesis.docx' });
  disco.set('p1:citas', { 1: 'Una idea [AR11111111].' });
  proyecto.estiloCitas = 'chicago-notes-bibliography';
  await assert.rejects(servicio.armar('u1', 'METODO'), (error) => {
    assert.ok(error instanceof documento.NormaConNotas);
    assert.match(error.message, /notas al pie/);
    return true;
  });
});

test('subir, leer, citar con rechazos, y descargar con la cita puesta', async () => {
  const subido = await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx(['La deserción universitaria crece.', 'Otra idea.']),
    nombre: 'Mi tesis.docx',
  });
  assert.equal(subido.parrafos, 2);

  const leido = await servicio.ver('u1', 'METODO');
  assert.deepEqual(leido.lineas, ['¶1 La deserción universitaria crece.', '¶2 Otra idea.']);
  assert.equal(leido.norma.nombre, 'APA 7.ª edición');

  const r = await servicio.citar('u1', 'METODO', [
    { p: 1, texto: 'La deserción universitaria crece [AR11111111].' },
    { p: 2, texto: 'Otra idea distinta [AR11111111].' },
    { p: 2, texto: 'Otra idea [ARFFFFFFFF].' },
    { p: 9, texto: 'No existe.' },
  ]);
  assert.equal(r.guardados, 1);
  assert.deepEqual(r.rechazados.map((x) => x.p), [2, 2, 9]);
  assert.match(r.rechazados[1].motivo, /ARFFFFFFFF/);
  assert.equal(r.citas, 1);

  // En la tanda siguiente Claude ve lo que ya marcó.
  assert.equal((await servicio.ver('u1', 'METODO')).lineas[0], '¶1 [citado] La deserción universitaria crece [AR11111111].');

  const citado = await servicio.armar('u1', 'METODO');
  const xml = new AdmZip(citado.buffer).getEntry('word/document.xml').getData().toString('utf8');
  assert.match(xml, /\(Tinto, 1975\)/);
  assert.match(xml, /Referencias/);
  assert.match(citado.nombreArchivo, /^mi-tesis-con-referencias-\d{4}-\d{2}-\d{2}\.docx$/);
});

test('mandar un párrafo sin marcas le quita las que tenía', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.']), nombre: 'a.docx' });
  await servicio.citar('u1', 'METODO', [{ p: 1, texto: 'Uno [FALTA FUENTE].' }]);
  const r = await servicio.citar('u1', 'METODO', [{ p: 1, texto: 'Uno.' }]);
  assert.equal(r.parrafos, 0);
  assert.equal(r.faltas, 0);
});

test('volver a subirlo con un párrafo nuevo delante conserva las citas', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.']), nombre: 'a.docx' });
  await servicio.citar('u1', 'METODO', [{ p: 1, texto: 'Uno [AR11111111].' }]);

  const otra = await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Nuevo.', 'Uno.']), nombre: 'a.docx' });
  assert.equal(otra.citados, 1);
  assert.equal(otra.perdidos, 0);
  assert.deepEqual(disco.get('p1:citas'), { 2: 'Uno [AR11111111].' });
});

test('Claude sabe que hay un documento aunque no haya nada más guardado', async () => {
  assert.equal(await servicio.aviso('u1', 'METODO'), null);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.']), nombre: 'a.docx' });
  assert.match(await servicio.aviso('u1', 'METODO'), /ver_mi_documento/);
});

test('con el proyecto ya creado pero sin licencia vigente tampoco se sube', async () => {
  // Que el proyecto exista no prueba nada: puede ser de una licencia caducada,
  // o creado por una plantilla antes de que esta la exigiera.
  proyecto = { ...PROYECTO };
  conLicencia = [];
  const r = await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.']), nombre: 'tesis.docx' });
  assert.equal(r, null);
  assert.equal(disco.size, 0);
});

// ── Humanizar ──────────────────────────────────────────────────────────────

const xmlDe = (buffer) => new AdmZip(buffer).getEntry('word/document.xml').getData().toString('utf8');
const textosDe = (buffer) =>
  [...xmlDe(buffer).matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((m) =>
    [...m[1].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(''),
  );

test('humanizar: guarda lo aprobado, rechaza lo que cambia datos, y lo descarga revisado', async () => {
  await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx([
      'Asimismo, cabe destacar que la muestra estuvo constituida por 120 docentes.',
      'Es importante mencionar que el alfa fue de 0,89.',
    ]),
    nombre: 'Mi tesis.docx',
  });

  const r = await servicio.humanizar('u1', 'METODO', [
    { p: 1, texto: 'La muestra fue de 120 docentes.' },
    { p: 2, texto: 'El alfa fue de 0,9.' },
    { p: 2, texto: 'El alfa fue de 0,89 [AR11111111].' },
  ]);
  assert.equal(r.guardados, 1);
  assert.deepEqual(r.rechazados.map((x) => x.p), [2, 2]);
  assert.match(r.rechazados[0].motivo, /0,89/);
  assert.match(r.rechazados[1].motivo, /citar_mi_documento/);

  // La ronda siguiente ve el texto nuevo, marcado.
  const leido = await servicio.ver('u1', 'METODO');
  assert.equal(leido.lineas[0], '¶1 [humanizado] La muestra fue de 120 docentes.');
  assert.equal(leido.humanizados, 1);
  assert.match(await servicio.aviso('u1', 'METODO'), /humanices/);

  const armado = await servicio.armar('u1', 'METODO');
  assert.deepEqual(textosDe(armado.buffer), ['La muestra fue de 120 docentes.', 'Es importante mencionar que el alfa fue de 0,89.']);
  assert.match(armado.nombreArchivo, /^mi-tesis-revisado-\d{4}-\d{2}-\d{2}\.docx$/);
  // El Word subido no se sobrescribe: se puede volver atrás.
  assert.match(xmlDe(disco.get('p1:original')), /Asimismo/);

  const deshecho = await servicio.humanizar('u1', 'METODO', [], [1]);
  assert.equal(deshecho.deshechos, 1);
  assert.equal(deshecho.humanizados, 0);
});

test('con reporte de similitud, lo marcado que queda casi igual se rechaza y lo limpio no se mide', async () => {
  const marcado =
    'El alto número de jueces provisionales viene de tiempo atrás y empeora porque el Estado no convoca concursos públicos.';
  const limpio = 'Nuestra posición como equipo es que la reforma tiene que empezar por los concursos de méritos.';
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx([marcado, limpio]), nombre: 'Mi tesis.docx' });
  const palabras = (t) => t.split(/\s+/).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
  disco.set('p1:reporteSimilitud', {
    tipo: 'similitud',
    porcentaje: 50,
    palabras: [...palabras(marcado), ...palabras(limpio)].join(' '),
    ia: '1'.repeat(palabras(marcado).length) + '0'.repeat(palabras(limpio).length),
  });

  const r = await servicio.humanizar('u1', 'METODO', [
    {
      p: 1,
      texto: 'Hoy, el alto número de jueces provisionales viene de tiempo atrás y empeora porque el Estado no convoca concursos públicos.',
    },
    { p: 2, texto: 'Como equipo, nuestra posición es que la reforma tiene que empezar por los concursos de méritos.' },
  ]);
  assert.equal(r.guardados, 1);
  assert.deepEqual(r.rechazados.map((x) => x.p), [1]);
  assert.match(r.rechazados[0].motivo, /TURNITIN LO MARCÓ/);

  const rehecho = await servicio.humanizar('u1', 'METODO', [
    {
      p: 1,
      texto: 'Las plazas sin titular se acumulan desde hace años, y cada convocatoria pública que el Estado deja pasar las multiplica.',
    },
  ]);
  assert.equal(rehecho.guardados, 1);
  assert.deepEqual(rehecho.rechazados, []);
});

test('ChatGPT (estricto): no deja volver a pulir un párrafo ya humanizado y limpio (G3, 10-dic-2026)', async () => {
  const uno = 'Asimismo, cabe destacar que la muestra estuvo constituida por 120 docentes de la provincia.';
  const dos = 'Es importante mencionar que el instrumento fue validado por tres expertos en la materia.';
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx([uno, dos]), nombre: 'Mi tesis.docx' });
  const primera = await servicio.humanizar(
    'u1',
    'METODO',
    [
      { p: 1, texto: 'Participaron 120 docentes de la provincia, todos los que había.' },
      { p: 2, texto: 'Tres expertos en la materia revisaron el instrumento antes de aplicarlo.' },
    ],
    [],
    { estricto: true },
  );
  assert.equal(primera.guardados, 2);

  // Segunda pasada: el párrafo limpio se rechaza; con aviso (dos arranques de manual) sí se rehace.
  disco.set('p1:reescritos', {
    ...disco.get('p1:reescritos'),
    2: {
      original: dos,
      texto: 'Para validar el instrumento se utilizó el juicio de expertos. Respecto a su número, fueron tres en la materia.',
    },
  });
  const segunda = await servicio.humanizar(
    'u1',
    'METODO',
    [
      { p: 1, texto: 'En la provincia había 120 docentes y participaron todos.' },
      { p: 2, texto: 'El instrumento pasó por tres expertos en la materia antes de aplicarse.' },
    ],
    [],
    { estricto: true },
  );
  assert.equal(segunda.guardados, 1);
  assert.deepEqual(segunda.rechazados.map((x) => x.p), [1]);
  assert.match(segunda.rechazados[0].motivo, /ya está humanizado y no tiene nada que corregir/);

  // Con Claude no se bloquea.
  const claude = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: 'En la provincia había 120 docentes y participaron todos.' }]);
  assert.equal(claude.guardados, 1);
});

test('lo reescrito en una ronda floja vuelve a salir si no pasa el control de hoy', async () => {
  const flojo =
    'El alto número de jueces provisionales viene de tiempo atrás y empeora porque el Estado no convoca concursos públicos.';
  const bueno = 'La independencia judicial depende de que los magistrados tengan una plaza estable y protegida.';
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx([flojo, bueno]), nombre: 'Mi tesis.docx' });
  // Ronda vieja, sin reporte: se guardó casi igual.
  disco.set('p1:reescritos', {
    1: { original: flojo, texto: `Hoy, ${flojo[0].toLowerCase()}${flojo.slice(1)}` },
    2: { original: bueno, texto: 'Que los magistrados tengan plaza estable y protegida sostiene la independencia del juez.' },
  });
  const palabras = (t) => t.split(/\s+/).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
  disco.set('p1:reporteSimilitud', {
    tipo: 'similitud',
    porcentaje: 60,
    palabras: [...palabras(flojo), ...palabras(bueno)].join(' '),
    ia: '1'.repeat(palabras(flojo).length + palabras(bueno).length),
  });

  const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'similitud' });
  assert.equal(leido.pendientes, 1);
  assert.match(leido.lineas[0], /^¶1 \(100 % coincide\) \[ya reescrito, pero sigue cerca de la fuente: hazlo de nuevo\]/);
});

test('sin reporte ni rojo, «todo» da toda la prosa pendiente con la voz guardada', async () => {
  await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx([
      'Asimismo, cabe destacar que la muestra estuvo constituida por 120 docentes de tres colegios de Lima.',
      'Resultados',
      'Es importante mencionar que el alfa de Cronbach fue de 0,89 en la escala completa del estudio.',
    ]),
    nombre: 'Mi tesis.docx',
  });
  disco.set('p1:voz', { parrafos: ['Un párrafo que escribió el tesista.'] });

  const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'todo' });
  assert.equal(leido.tipoReporte, 'todo');
  assert.equal(leido.marcados, 2);
  assert.deepEqual(leido.lineas.map((l) => l.slice(0, 11)), ['¶1 Asimismo', '¶3 Es impor']);
  assert.deepEqual(leido.voz, ['Un párrafo que escribió el tesista.']);

  await servicio.humanizar('u1', 'METODO', [
    { p: 1, texto: 'La muestra fue de 120 docentes, repartidos en tres colegios de Lima que aceptaron participar.' },
  ]);
  const despues = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'todo' });
  assert.equal(despues.pendientes, 1);
  assert.match(despues.lineas[0], /^¶3 /);
});

test('humanizar un párrafo citado exige sus marcas, y la cita sale en el texto nuevo', async () => {
  await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx(['Cabe destacar que la deserción universitaria constituye un problema creciente.']),
    nombre: 'a.docx',
  });
  await servicio.citar('u1', 'METODO', [
    { p: 1, texto: 'Cabe destacar que la deserción universitaria constituye un problema creciente [AR11111111].' },
  ]);

  const sinMarca = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: 'La deserción universitaria crece.' }]);
  assert.match(sinMarca.rechazados[0].motivo, /AR11111111/);

  const bien = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: 'La deserción universitaria crece [AR11111111].' }]);
  assert.equal(bien.guardados, 1);

  const armado = await servicio.armar('u1', 'METODO');
  assert.equal(textosDe(armado.buffer)[0], 'La deserción universitaria crece (Tinto, 1975).');
  assert.match(armado.nombreArchivo, /con-referencias/);
});

test('partir un párrafo corre los números y cada cita va con su parte', async () => {
  await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx(['Primera idea del estudio. Segunda idea distinta.', 'Tercera idea.']),
    nombre: 'a.docx',
  });

  const r = await servicio.humanizar('u1', 'METODO', [
    { p: 1, texto: 'Primera idea del estudio. [APARTE] Segunda idea distinta.' },
  ]);
  assert.equal(r.partidos, 1);
  assert.equal((await servicio.ver('u1', 'METODO')).lineas[0], '¶1 [humanizado] Primera idea del estudio. [APARTE] Segunda idea distinta.');

  // Citar sobre el texto humanizado: una marca en cada parte y otra en el párrafo de detrás.
  const citado = await servicio.citar('u1', 'METODO', [
    { p: 1, texto: 'Primera idea del estudio [AR11111111]. [APARTE] Segunda idea distinta [FALTA FUENTE].' },
    { p: 2, texto: 'Tercera idea [AR11111111].' },
  ]);
  assert.equal(citado.guardados, 2, JSON.stringify(citado.rechazados));

  const armado = await servicio.armar('u1', 'METODO');
  assert.deepEqual(textosDe(armado.buffer).slice(0, 3), [
    'Primera idea del estudio (Tinto, 1975).',
    'Segunda idea distinta [falta fuente].',
    'Tercera idea (Tinto, 1975).',
  ]);
});

test('volver a subir el Word conserva lo humanizado, y el ya revisado no cuenta como perdido', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Cabe destacar que crece.']), nombre: 'a.docx' });
  await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: 'Crece.' }]);

  const otra = await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Nuevo.', 'Cabe destacar que crece.']), nombre: 'a.docx' });
  assert.equal(otra.humanizados, 1);
  assert.deepEqual(Object.keys(disco.get('p1:reescritos')), ['2']);

  const revisado = await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Nuevo.', 'Crece.']), nombre: 'a.docx' });
  assert.equal(revisado.humanizados, 0);
  assert.equal(revisado.humanizadosPerdidos, 0);
});

test('el reporte de IA (Turnitin o Huella) vuelve: opcional, solo lo marcado, y rehace lo humanizado que sigue marcado', async () => {
  const reporteIa = require('../src/modules/projects/project.reporte-ia');
  const marcado =
    'La inteligencia artificial generativa transforma de manera profunda los procesos educativos en las ' +
    'instituciones de educación inicial del país durante los últimos años de la década.';
  const limpio =
    'Este párrafo lo escribió la autora con sus palabras y sirve de muestra de cómo escribe ella cuando ' +
    'nadie la ayuda, con oraciones largas y conectores propios que usa siempre.';
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx([marcado, limpio]), nombre: 't.docx' });

  // Lo que el lector devuelve: las palabras del texto y cuáles marcó (todo el primer párrafo).
  const palabrasDe = (t) => t.split(/\s+/).map(reporteIa.normalizar).filter(Boolean);
  const reporteDe = (marcadoTexto, fuente) => {
    const a = palabrasDe(marcadoTexto);
    const b = palabrasDe(limpio);
    return { tipo: 'ia', fuente, porcentaje: 33, palabras: [...a, ...b].join(' '), ia: '1'.repeat(a.length) + '0'.repeat(b.length) };
  };
  const leerReal = reporteIa.leer;
  try {
    reporteIa.leer = async () => reporteDe(marcado, 'turnitin');
    const subido = await servicio.subirReporte({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-'), nombre: 'ia.pdf' });
    assert.equal(subido.tipo, 'ia');
    assert.equal(subido.fuente, 'turnitin');
    assert.equal(subido.marcados, 1);

    const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true });
    assert.equal(leido.tipoReporte, 'ia');
    assert.equal(leido.reporteIa.fuente, 'turnitin');
    assert.deepEqual(leido.lineas.map((l) => l.split(' ')[0]), ['¶1']);
    assert.match(await servicio.aviso('u1', 'METODO'), /reporte de IA de Turnitin \(33 %\)/);

    // Se humaniza ¶1 y ya no queda nada.
    const nuevo =
      'En las aulas de inicial del país, durante los últimos años de la década, la inteligencia artificial ' +
      'generativa cambió de raíz cómo se enseña y cómo se aprende en esas instituciones educativas.';
    const r = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: nuevo }]);
    assert.equal(r.guardados, 1, JSON.stringify(r.rechazados));
    assert.equal(r.marcadosPor, 'ia');
    assert.equal(r.marcadosPendientes, 0);
    assert.equal((await servicio.ver('u1', 'METODO', { soloMarcados: true })).lineas.length, 0);

    // Segunda pasada: el reporte de Huella del Word humanizado sigue marcando ¶1 → vuelve, con su texto nuevo.
    await new Promise((listo) => setTimeout(listo, 5));
    reporteIa.leer = async () => reporteDe(nuevo, 'huella');
    const otra = await servicio.subirReporte({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-'), nombre: 'huella.pdf' });
    assert.equal(otra.fuente, 'huella');
    assert.equal(otra.marcados, 1);
    const segunda = await servicio.ver('u1', 'METODO', { soloMarcados: true });
    assert.equal(segunda.lineas.length, 1);
    assert.match(segunda.lineas[0], /ya humanizado, pero el reporte lo sigue marcando/);
    assert.match(segunda.lineas[0], /cambió de raíz/);
  } finally {
    reporteIa.leer = leerReal;
  }

  // Uno guardado antes de retirarlo (sin «fuente») no cuenta: «solo lo marcado» es toda la prosa.
  disco.set('p1:reporteIa', { tipo: 'ia', porcentaje: 60, palabras: 'x', ia: '1' });
  disco.delete('p1:reescritos');
  const sinReporte = await servicio.ver('u1', 'METODO', { soloMarcados: true });
  assert.equal(sinReporte.tipoReporte, 'todo');
  assert.equal(sinReporte.reporteIa, undefined);
  assert.doesNotMatch(await servicio.aviso('u1', 'METODO'), /reporte de IA/);
});

test('lo resaltado en rojo se trabaja como un reporte: solo eso, por tramos, con la voz del amarillo', async () => {
  const run = (t, color) =>
    `<w:r>${color ? `<w:rPr>${color}</w:rPr>` : ''}<w:t xml:space="preserve">${t}</w:t></w:r>`;
  const ROJO = '<w:highlight w:val="red"/>';
  const AMARILLO = '<w:highlight w:val="yellow"/>';
  const suyo =
    'Este párrafo lo escribí yo con mis palabras y lo marqué en amarillo para que se sepa, con oraciones ' +
    'largas y los conectores que uso siempre, por lo que el tono es llano y la redacción es mía de principio ' +
    'a fin, sin ayuda de nadie y sin que nadie me diga cómo tengo que escribir mi propia tesis.';
  const cuerpo = [
    // ¶1 amarillo entero: la voz.
    `<w:p>${run(suyo, AMARILLO)}</w:p>`,
    // ¶2 rojo entero, partido en dos corridas con un espacio sin color en medio.
    `<w:p>${run('El verdadero desafío estriba en el equilibrio.', ROJO)}${run(' ')}${run('La norma exige filtros.', ROJO)}</w:p>`,
    // ¶3 rojo solo en la segunda oración, con sombreado en vez de resaltador.
    `<w:p>${run('Lo escribí yo y se queda así. ', AMARILLO)}${run('Cabe destacar que resulta indispensable el control.', '<w:shd w:val="clear" w:fill="FF0000"/>')}</w:p>`,
    // ¶4 sin color.
    `<w:p>${run('Un párrafo sin color.')}</w:p>`,
  ].join('');
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body>${cuerpo}<w:sectPr/></w:body></w:document>`));
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: zip.toBuffer(), nombre: 'rojo.docx' });

  // Leído entero, cada párrafo en rojo lo dice.
  const entero = await servicio.ver('u1', 'METODO');
  assert.equal(entero.enRojo, 2);
  assert.match(entero.lineas[1], /^¶2 \[en rojo\] /);
  assert.match(entero.lineas[2], /^¶3 \[en parte en rojo\] /);

  // Sin reporte de Turnitin, "solo lo marcado" es lo rojo.
  const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true });
  assert.equal(leido.tipoReporte, 'rojo');
  assert.equal(leido.marcados, 2);
  assert.match(leido.lineas[0], /^¶2 \(todo en rojo\) El verdadero/);
  assert.match(leido.lineas[1], /^¶3 \(en rojo SOLO: «Cabe destacar que resulta indispensable el control\.»\) Lo escribí/);
  assert.deepEqual(leido.voz, [suyo]);

  // Reescribir solo el tramo rojo no avisa de la oración amarilla que sigue igual.
  const r = await servicio.humanizar('u1', 'METODO', [
    { p: 3, texto: 'Lo escribí yo y se queda así. Sin ese control no se sostiene nada.' },
  ]);
  assert.equal(r.guardados, 1);
  assert.equal(r.marcadosPor, 'rojo');
  assert.equal(r.marcadosPendientes, 1);
  assert.ok(!r.avisos.some((a) => /idénticas/.test(a)), r.avisos.join('\n'));

  // Dejar igual la oración roja sí avisa.
  const igual = await servicio.humanizar('u1', 'METODO', [
    { p: 2, texto: 'Hace falta equilibrio y cuesta. La norma exige filtros.' },
  ]);
  assert.ok(igual.avisos.some((a) => /1 de 2 oraciones siguen idénticas/.test(a)), igual.avisos.join('\n'));

  const despues = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'rojo' });
  assert.equal(despues.pendientes, 0);
  assert.deepEqual(despues.lineas, []);

  // En el Word descargado, lo humanizado sigue en rojo: el resaltado lo quita el tesista.
  const armado = await servicio.armar('u1', 'METODO');
  const [, , p3] = documento.leer(armado.buffer);
  assert.equal(p3.texto, 'Lo escribí yo y se queda así. Sin ese control no se sostiene nada.');
  assert.ok(p3.rojo.length > 0 && p3.amarillo.length > 0);
});

test('la letra roja cuenta como rojo, como en el primer Word real que llegó así', async () => {
  const run = (t, rPr) => `<w:r><w:rPr>${rPr}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`;
  const cuerpo = [
    `<w:p>${run('Esto lo escribí yo.', '<w:highlight w:val="yellow"/>')}</w:p>`,
    `<w:p>${run('Esto lo hizo la IA y hay que humanizarlo.', '<w:color w:val="FF0000"/>')}</w:p>`,
    `<w:p>${run('Rojo oscuro también.', '<w:color w:val="C00000"/>')}</w:p>`,
    `<w:p>${run('Letra automática.', '<w:color w:val="auto"/>')}${run(' Letra azul.', '<w:color w:val="0070C0"/>')}</w:p>`,
  ].join('');
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile('word/document.xml', Buffer.from(`<w:document xmlns:w="${W}"><w:body>${cuerpo}<w:sectPr/></w:body></w:document>`));
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: zip.toBuffer(), nombre: 'letra.docx' });

  const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'rojo' });
  assert.equal(leido.marcados, 2);
  assert.deepEqual(leido.lineas.map((l) => l.slice(0, 17)), ['¶2 (todo en rojo)', '¶3 (todo en rojo)']);
});

test('pedir lo rojo de un Word sin rojo no devuelve nada que trabajar', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Uno.', 'Dos.']), nombre: 't.docx' });
  const leido = await servicio.ver('u1', 'METODO', { soloMarcados: true, reporte: 'rojo' });
  assert.equal(leido.tipoReporte, 'rojo');
  assert.equal(leido.marcados, 0);
  // Y sin rojo, "solo lo marcado" es toda la prosa: aquí, nada que pase de un rótulo.
  const todo = await servicio.ver('u1', 'METODO', { soloMarcados: true });
  assert.equal(todo.tipoReporte, 'todo');
  assert.equal(todo.lineas.length, 0);
});

test('partirCitado deja cada marca con su parte', () => {
  assert.deepEqual(servicio.partirCitado('Uno dos [AR11111111]. Tres [FALTA FUENTE].', [7, 6]), [
    'Uno dos [AR11111111].',
    'Tres [FALTA FUENTE].',
  ]);
});

// 8-dic-2026: el reporte de similitud de otra tesis seguía cruzándose con el Word
// nuevo y el humanizador rechazaba párrafos por fuentes que no eran suyas.
const HACE_DOS_HORAS = () => new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
const TESIS_A = ['La inteligencia artificial cambia la escuela.', 'El pensamiento crítico se evalúa con tareas.', 'Los docentes usan nuevas plataformas.'];
const TESIS_B = ['La comprensión lectora es baja en secundaria.', 'Los estudiantes no infieren lo que leen.', 'El hábito lector es escaso en casa.'];

test('al subir otro documento se quita el reporte de similitud del anterior', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_A), nombre: 'a.docx' });
  disco.set('p1:reporteSimilitud', { tipo: 'similitud', porcentaje: 29, subidoAt: HACE_DOS_HORAS() });
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_B), nombre: 'b.docx' });
  assert.equal(disco.has('p1:reporteSimilitud'), false);
});

test('una versión corregida del mismo Word conserva su reporte de similitud', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_A), nombre: 'a.docx' });
  disco.set('p1:reporteSimilitud', { tipo: 'similitud', porcentaje: 29, subidoAt: HACE_DOS_HORAS() });
  const corregida = [...TESIS_A.slice(0, 2), 'Los docentes usan plataformas nuevas.'];
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(corregida), nombre: 'a.docx' });
  assert.equal(disco.get('p1:reporteSimilitud')?.porcentaje, 29);
});

test('el reporte recién subido se queda aunque el Word que llega después sea otro', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_A), nombre: 'a.docx' });
  disco.set('p1:reporteSimilitud', { tipo: 'similitud', porcentaje: 18, subidoAt: new Date().toISOString() });
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_B), nombre: 'b.docx' });
  assert.equal(disco.get('p1:reporteSimilitud')?.porcentaje, 18);
});

test('Huella mide lo recién humanizado con sus vecinos: lo alto se pide rehacer una vez y luego se deja', async () => {
  const largo = (tema) =>
    `En el estudio sobre ${tema} participaron docentes de tres instituciones públicas de la región, quienes ` +
    'respondieron un cuestionario aplicado durante el segundo semestre del año académico en curso.';
  await servicio.subir({
    userId: 'u1',
    productCode: 'METODO',
    buffer: docx([largo('lectura'), largo('escritura'), largo('cálculo')]),
    nombre: 't.docx',
  });
  huellaFalsa.activa = true;
  huellaFalsa.pedidos = [];
  huellaFalsa.probabilidad = (t) => (/SIGUE IA/.test(t) ? 0.97 : 0.1);
  try {
    const nuevo = (extra) =>
      'Docentes de tres instituciones públicas de la región respondieron, durante el segundo semestre del año ' +
      `académico en curso, el cuestionario aplicado en el estudio sobre escritura ${extra}.`;
    const r = await servicio.humanizar('u1', 'METODO', [{ p: 2, texto: nuevo('SIGUE IA') }]);
    assert.equal(r.guardados, 1, JSON.stringify(r.rechazados));
    // Un solo pedido, con el final del párrafo de antes y el comienzo del de después.
    assert.equal(huellaFalsa.pedidos.length, 1);
    assert.match(huellaFalsa.pedidos[0].antes, /lectura/);
    assert.match(huellaFalsa.pedidos[0].despues, /cálculo/);
    assert.deepEqual(r.huella.altos, [{ p: 2, probabilidad: 0.97 }]);
    assert.deepEqual(r.huella.siguen, []);

    // Rehecho y todavía alto: ya no se pide más.
    const otra = await servicio.humanizar('u1', 'METODO', [{ p: 2, texto: nuevo('y SIGUE IA') }]);
    assert.deepEqual(otra.huella.altos, []);
    assert.deepEqual(otra.huella.siguen, [{ p: 2, probabilidad: 0.97 }]);

    // Y bajo, queda limpio.
    const limpio = await servicio.humanizar('u1', 'METODO', [{ p: 2, texto: nuevo('al fin') }]);
    assert.deepEqual(limpio.huella, { medidos: 1, altos: [], siguen: [] });
    assert.equal(disco.get('p1:reescritos')['2'].huellaAlta, undefined);
  } finally {
    huellaFalsa.activa = false;
  }
});

test('sin Huella configurada se guarda igual y no se mide nada', async () => {
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(['Cabe destacar que crece.']), nombre: 'a.docx' });
  const r = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: 'Crece.' }]);
  assert.equal(r.guardados, 1);
  assert.equal(r.huella, null);
});

test('las observaciones del asesor en PDF se guardan, salen en la ficha y se leen por partes (11-dic-2026)', async () => {
  const { pdfCon } = require('./ayudas/archivos');
  const lineas = Array.from({ length: 60 }, (_, i) => `Observacion ${i + 1}: corregir el indice y el tamano de letra del capitulo ${i + 1}.`);
  await servicio.subir({ userId: 'u1', productCode: 'METODO', buffer: docx(TESIS_A), nombre: 'a.docx' });

  const guardadas = await servicio.subirObservaciones({ userId: 'u1', productCode: 'METODO', buffer: pdfCon(lineas), nombre: 'ficha.pdf' });
  assert.equal(guardadas.nombre, 'ficha.pdf');
  assert.equal(guardadas.hayDocumento, true);

  const ficha = await servicio.fichaDe('u1', 'METODO');
  assert.equal(ficha.observaciones.nombre, 'ficha.pdf');

  const leidas = await servicio.verObservaciones('u1', 'METODO');
  assert.equal(leidas.parte, 1);
  assert.match(leidas.texto, /Observacion 1: corregir el indice/);
  // Una parte que no existe da la última, no un error.
  assert.equal((await servicio.verObservaciones('u1', 'METODO', 99)).parte, leidas.partes);
});

test('un PDF de observaciones sin texto (escaneado) se rechaza, y sin licencia no se guarda', async () => {
  const material = require('../src/modules/projects/project.material');
  await assert.rejects(
    servicio.subirObservaciones({ userId: 'u1', productCode: 'METODO', buffer: Buffer.from('%PDF-1.4\n%%EOF'), nombre: 'x.pdf' }),
    material.MaterialNoValido,
  );
  conLicencia = [];
  const { pdfCon } = require('./ayudas/archivos');
  const r = await servicio.subirObservaciones({
    userId: 'u1',
    productCode: 'METODO',
    buffer: pdfCon(Array.from({ length: 10 }, () => 'Corregir el planteamiento del problema y sus objetivos.')),
    nombre: 'f.pdf',
  });
  assert.equal(r, null);
  assert.equal(await servicio.verObservaciones('u1', 'METODO'), null);
});

test('un párrafo con material se guarda con su origen, pide la cita y no levanta la pausa del resto', async () => {
  const originales = await prepararGenerico();
  comprobarPausa(await verIa());
  const texto = `${originales[0]} En una encuesta respondieron 148 hogares.`;
  const material = [{ tipo: 'fuente', origen: 'Tinto, V. [AR11111111]', datos: 'encuesta a 148 hogares' }];
  const sin = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto }]);
  assert.match(sin.rechazados[0].motivo, /148.*no se añaden datos/);
  const con = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto, material }]);
  assert.deepEqual(con.rechazados, []);
  assert.deepEqual(con.porCitar, [1]);
  assert.deepEqual(disco.get('p1:reescritos')[1].material, material);
  comprobarPausa(await verIa());
  // Retocarlo después no obliga a declarar otra vez lo mismo.
  const retoque = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: texto.replace('respondieron', 'contestaron') }]);
  assert.deepEqual(retoque.rechazados, []);
  assert.deepEqual(disco.get('p1:reescritos')[1].material, material);
  const falsa = await servicio.humanizar('u1', 'METODO', [{ p: 2, texto: `${originales[1]} Son 30 hogares.`,
    material: [{ tipo: 'fuente', origen: 'un estudio conocido', datos: '30 hogares' }] }]);
  assert.match(falsa.rechazados[0].motivo, /DOI/);
});

test('un caso propio se guarda sin pedir cita', async () => {
  const originales = await prepararGenerico();
  const r = await servicio.humanizar('u1', 'METODO', [{ p: 1, texto: `${originales[0]} Así pasó con 12 vecinos.`,
    material: [{ tipo: 'caso', origen: 'Lo contó el tesista', datos: 'pasó con 12 vecinos' }] }]);
  assert.equal(r.guardados, 1);
  assert.deepEqual(r.porCitar, []);
});
