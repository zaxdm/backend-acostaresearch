'use strict';

/**
 * El Word que subió el tesista, para citarlo o para humanizarlo: lo que junta el
 * archivo, sus fuentes, lo reescrito y la norma del proyecto. Cómo se escriben
 * las citas dentro del Word está en `project.documento`, y los párrafos
 * humanizados en `project.reescritura`.
 *
 * EL RECORRIDO
 * ------------
 * 1. El tesista sube su .docx desde el panel. Se guarda entero.
 * 2. En la conversación, Claude lo lee por párrafos (`ver`), busca fuentes y le
 *    enseña un resumen antes de tocar nada.
 * 3. Con su visto bueno, manda los párrafos con las marcas puestas (`citar`).
 *    Solo se guardan las marcas: el Word no se toca hasta que se descarga.
 * 4. Para humanizarlo, Claude manda los párrafos reescritos (`humanizar`), con
 *    el visto bueno del tesista. Se guarda el texto nuevo junto al original.
 * 5. Cada descarga (`armar`) escribe primero los párrafos humanizados y después
 *    pone las citas en la norma que tenga el proyecto en ese momento. Cambiar de
 *    norma no obliga a volver a citar, y el Word subido nunca se sobrescribe.
 */

const projectRepository = require('./project.repository');
const almacen = require('./project.storage');
const documento = require('./project.documento');
const reescritura = require('./project.reescritura');
const reporteIa = require('./project.reporte-ia');
const material = require('./project.material');
const controles = require('./project.humanizado-controles');
const controlIa = require('./project.humanizador-ia');
const { randomUUID, createHash } = require('node:crypto');
const exigente = require('./project.similitud-exigente');
const redaccion = require('./redaccion.service');
const huella = require('../huella/huella.parrafos');
const normas = require('./project.normas');
const citas = require('./project.citas');
const descarga = require('./project.descarga');
const referenceService = require('../references/reference.service');
const { enSerie } = require('../../shared/utils/enSerie');
const logger = require('../../config/logger');
const wordPool = require('../../lib/wordPool');
const { partirCitado } = require('./word.generacion');

/** Caracteres de texto por cada respuesta de `ver`: lo que cabe holgado en una llamada del conector. */
const POR_TANDA = 24000;

/**
 * Con el reporte de Turnitin, Claude lee solo lo marcado y lo reescribe en la
 * misma vuelta: la tanda es más corta porque lo que escribe de vuelta ocupa lo
 * mismo que lo que lee.
 */
const POR_TANDA_MARCADOS = 12000;

/**
 * Subir, citar y quitar el documento van de uno en uno por proyecto. Las citas
 * se leen, se fusionan y se escriben: dos tandas a la vez leían las dos lo de
 * antes, y la segunda borraba las marcas de la primera.
 */
const claveDelDocumento = (userId, productCode) => `documento:${userId}:${productCode}`;

const contarMarcas = (texto) => [...String(texto).matchAll(citas.MARCA)].length;
const contarFaltas = (texto) => String(texto).match(documento.FALTA)?.length ?? 0;

/** Las marcas de un párrafo, ordenadas, para comparar las de antes con las de después. */
const marcasDe = (texto) =>
  [
    ...[...String(texto ?? '').matchAll(citas.MARCA)].map((m) => m[0]),
    ...Array.from({ length: contarFaltas(texto ?? '') }, () => '[FALTA FUENTE]'),
  ].sort();

/**
 * El texto sin las marcas y sin el espacio que llevan delante: «crece [AR…].» es
 * «crece.», y así se escribe en el Word antes de poner la cita con su espacio.
 */
const quitarMarcas = (texto) =>
  String(texto)
    .replace(/[ \t]*\[AR[0-9A-F]{8}(?::[^\]\n]{1,40})?\]/g, '')
    .replace(/[ \t]*\[FALTA FUENTE\]/gi, '');

/** Lo que Claude ve y lo que se compara: lo humanizado si lo hay, y si no, lo del Word. */
const textoVigente = (parrafo, reescritos) => reescritos[parrafo.id]?.texto ?? parrafo.texto;

/** Rótulos y notas de tabla o figura: «Tabla 3», «Figura 1», «Nota. Elaboración propia». No se humanizan. */
const ROTULO = /^((tabla|figura|gr[aá]fico|cuadro|ilustraci[oó]n)\s+\d+|nota\.\s)/i;

/** La norma, sin pasar por `project.service`, que es quien importa este módulo. */
function normaDe(proyecto) {
  const norma = normas.normaDe(proyecto?.estiloCitas);
  return { id: norma.id, nombre: norma.nombre, familia: norma.familia, elegida: Boolean(proyecto?.estiloCitas) };
}

/**
 * El proyecto, creado si hace falta, pero solo con licencia vigente del método.
 *
 * Es el mismo criterio que la norma y el análisis: el proyecto nace del
 * conector, y crearlo desde la web sin licencia sería tener el de un método que
 * no se compró.
 *
 * La licencia se mira SIEMPRE, también si el proyecto ya existe: que exista no
 * prueba nada —puede ser de una licencia caducada, o de antes de que la
 * plantilla la exigiera— y aquí se suben hasta 40 MB por vez.
 */
async function proyectoConLicencia(userId, productCode) {
  const conLicencia = await projectRepository.productosConLicencia(userId);
  if (!conLicencia.includes(productCode)) return null;
  const actual = await projectRepository.buscar(userId, productCode);
  return actual ?? projectRepository.asegurar(userId, productCode);
}

async function cargar(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;
  const buffer = await almacen.leerDocumento(proyecto.id);
  return buffer ? { proyecto, buffer } : null;
}

/**
 * El texto del Word subido, para ver si es del tema de la licencia
 * (`licensing/license.tema`, 22-nov-2026). Null si no hay documento.
 */
async function textoParaElTema(userId, productCode) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;
  const ficha = await almacen.leerFichaDeDocumento(cargado.proyecto.id).catch(() => null);
  return {
    texto: documento.leer(cargado.buffer).map((p) => p.texto).join('\n'),
    nombre: ficha?.nombre ?? 'su documento',
  };
}

/**
 * Guarda el Word que subió.
 *
 * Si ya había uno citado, las citas se pasan al nuevo por el texto de cada
 * párrafo: corregir una coma y volver a subirlo no puede costarle las demás.
 * Devuelve null si no tiene licencia de ese método.
 */
function subir(argumentos) {
  return enSerie(claveDelDocumento(argumentos.userId, argumentos.productCode), () => subirEnSuTurno(argumentos));
}

async function subirEnSuTurno({ userId, productCode, buffer, nombre }) {
  const parrafos = documento.leer(buffer);
  if (parrafos.length === 0) {
    throw new documento.DocumentoNoValido('Ese documento no tiene texto que citar.');
  }

  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;

  // Primero lo humanizado, porque las citas de un párrafo humanizado van sobre su texto nuevo.
  const reescritosAnteriores = await almacen.leerReescritosDeDocumento(proyecto.id);
  const { reescritos, perdidos: humanizadosPerdidos } = reubicarReescritos(reescritosAnteriores, parrafos);
  const vigentes = parrafos.map((p) => ({ ...p, texto: textoVigente(p, reescritos) }));
  const anteriores = await almacen.leerCitasDeDocumento(proyecto.id);
  const { citados, perdidos } = documento.reubicar(anteriores, vigentes);
  const reporteDeOtroWord = await reporteDeOtroDocumento(proyecto.id, parrafos);
  const estadoIa = await controlDelDocumento(proyecto.id, buffer, {
    heredar: Object.keys(reescritos).length > 0,
    anterior: await almacen.leerDocumento(proyecto.id),
  });
  if (estadoIa.prueba) {
    estadoIa.prueba.total ??= estadoIa.prueba.ids.length;
    const reubicados = new Map(Object.entries(reescritos).map(([id, entrada]) => [entrada, Number(id)]));
    const ubicar = (ids) => ids.map((id) => reubicados.get(reescritosAnteriores[id])).filter((id) => id != null);
    estadoIa.prueba.ids = ubicar(estadoIa.prueba.ids);
    if (estadoIa.prueba.saltados) estadoIa.prueba.saltados = ubicar(estadoIa.prueba.saltados);
  }

  const ficha = {
    nombre: nombre || 'documento.docx',
    subidoAt: new Date().toISOString(),
    parrafos: parrafos.length,
    palabras: parrafos.reduce((suma, p) => suma + p.texto.trim().split(/\s+/).length, 0),
  };
  await almacen.guardarDocumento(proyecto.id, buffer, ficha);
  await almacen.guardarCitasDeDocumento(proyecto.id, citados);
  await almacen.guardarReescritosDeDocumento(proyecto.id, reescritos);
  await almacen.guardarControlIa(proyecto.id, estadoIa);
  if (reporteDeOtroWord) await almacen.borrarReporteSimilitud(proyecto.id);

  return {
    ...ficha,
    citados: Object.keys(citados).length,
    perdidos,
    humanizados: Object.keys(reescritos).length,
    humanizadosPerdidos,
  };
}

/** El reporte de similitud que acaba de subir (con su Word, o justo antes) se queda aunque cambie el Word. */
const REPORTE_RECIENTE_MS = 30 * 60 * 1000;

/**
 * Si el reporte de similitud guardado es del Word anterior y el nuevo es otro
 * documento. Se cruzaba igual con el nuevo y el humanizador rechazaba párrafos
 * por fuentes de otra tesis (prueba del 8-dic-2026). Es otro documento cuando
 * menos de la mitad de sus párrafos estaban en el anterior; un reporte subido
 * hace menos de media hora se queda, porque puede ser el de este Word.
 */
async function reporteDeOtroDocumento(projectId, parrafos) {
  const reporte = await almacen.leerReporteSimilitud(projectId).catch(() => null);
  if (!reporte) return false;
  const subido = Date.parse(reporte.subidoAt ?? '');
  if (Number.isFinite(subido) && Date.now() - subido < REPORTE_RECIENTE_MS) return false;
  const anterior = await almacen.leerDocumento(projectId);
  if (!anterior) return false;
  const delAnterior = new Set(documento.leer(anterior).map((p) => documento.esqueleto(p.texto)));
  const comunes = parrafos.filter((p) => delAnterior.has(documento.esqueleto(p.texto))).length;
  return comunes * 2 < parrafos.length;
}

/**
 * Los párrafos humanizados de un Word anterior, en el Word nuevo.
 *
 * Cada uno se busca por su texto original. Si en el Word nuevo ya está el texto
 * humanizado —porque el tesista descargó el revisado y lo volvió a subir—, ya
 * no hace falta y no cuenta como perdido.
 */
function reubicarReescritos(anteriores, parrafos) {
  const porEsqueleto = new Map();
  for (const parrafo of parrafos) {
    const clave = documento.esqueleto(parrafo.texto);
    if (!porEsqueleto.has(clave)) porEsqueleto.set(clave, []);
    porEsqueleto.get(clave).push(parrafo.id);
  }

  const usados = new Set();
  const reescritos = {};
  let perdidos = 0;

  for (const [id, entrada] of Object.entries(anteriores ?? {})) {
    const candidatos = (porEsqueleto.get(documento.esqueleto(entrada.original)) ?? []).filter((c) => !usados.has(c));
    if (candidatos.length === 0) {
      const yaPuesto = reescritura.partesDe(entrada.texto).every((parte) => porEsqueleto.has(documento.esqueleto(parte)));
      if (!yaPuesto) perdidos += 1;
      continue;
    }
    const elegido = candidatos.reduce((mejor, c) =>
      Math.abs(c - Number(id)) < Math.abs(mejor - Number(id)) ? c : mejor,
    );
    usados.add(elegido);
    reescritos[elegido] = entrada;
  }

  return { reescritos, perdidos };
}

function quitar(userId, productCode) {
  return enSerie(claveDelDocumento(userId, productCode), () => quitarEnSuTurno(userId, productCode));
}

async function quitarEnSuTurno(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  return proyecto ? almacen.borrarDocumento(proyecto.id) : false;
}

/**
 * Guarda el reporte de Turnitin (PDF) del documento: el de similitud o el de IA,
 * o el reporte de Huella IA, que se guarda como el de IA.
 *
 * Se puede subir antes o después del Word: se guardan sus palabras y cuáles
 * marcó, y el cruce con los párrafos se hace al leer. Devuelve null sin
 * licencia; lanza `ReporteNoValido` si el PDF no es ninguno de esos reportes.
 *
 * El de IA se retiró el 6-oct-2026 y volvió el 11-dic-2026, junto con el de
 * Huella, a pedido del dueño: subirlo es opcional, y con él se humaniza de una
 * vez solo lo marcado. Se cruza con el texto vigente (lo ya humanizado), porque
 * en la segunda pasada el reporte es del Word que se le dio.
 */
function subirReporte(argumentos) {
  return enSerie(claveDelDocumento(argumentos.userId, argumentos.productCode), () => subirReporteEnSuTurno(argumentos));
}

async function subirReporteEnSuTurno({ userId, productCode, buffer, nombre }) {
  const leido = await reporteIa.leer(buffer);
  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;

  // Los reportes de antes de leer el de similitud no traían el tipo: eran de IA.
  const tipo = leido.tipo ?? 'ia';
  const { porLeer, ...cabecera } = leido;
  const reporte = {
    ...(tipo === 'ia' ? { id: randomUUID() } : {}),
    nombre: nombre || `reporte-${tipo}.pdf`,
    subidoAt: new Date().toISOString(),
    ...cabecera,
    tipo,
    ...(porLeer ? { leyendo: true } : {}),
  };
  const word = await almacen.leerDocumento(proyecto.id);
  if (tipo === 'ia') {
    const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id);
    reporte.humanizadosAntes = Object.keys(reescritos).map(Number);
    if (word && !porLeer) fijarMarcasIa(reporte, word, reescritos);
    // Recupera también el vigente anterior de instalaciones que aún no tenían historial.
    const anterior = await almacen.leerReporteIaDeDocumento(proyecto.id).catch(() => null);
    if (anterior) await conservarReporteIa(proyecto.id, anterior);
  }
  await guardarReporte(proyecto.id, reporte);
  if (porLeer) {
    // No se espera: tarda más de lo que aguanta la subida. Se cruza al terminar.
    leerLasFotos({ userId, productCode, proyecto, buffer, reporte }).catch(() => {});
    return { tipo, nombre: reporte.nombre, porcentaje: reporte.porcentaje ?? null, marcados: null, hayDocumento: Boolean(word), porLeer };
  }
  let marcados = null;
  if (word) {
    let parrafos = documento.leer(word);
    if (tipo === 'ia') {
      parrafos = conTextoVigente(parrafos, await almacen.leerReescritosDeDocumento(proyecto.id));
      await redaccion.recordarVozDelReporte(proyecto, parrafos, reporteIa.cruzar(reporte, parrafos));
    }
    marcados = parrafosMarcados(parrafos, reporte, word).length;
  }
  return {
    tipo,
    ...(reporte.fuente ? { fuente: reporte.fuente } : {}),
    nombre: reporte.nombre,
    porcentaje: reporte.porcentaje ?? null,
    marcados,
    hayDocumento: Boolean(word),
  };
}

/**
 * Las observaciones de su asesor o del jurado, en un PDF que no es un reporte
 * de Turnitin (11-dic-2026). Se guarda su texto para que Claude las levante una
 * por una sobre el Word subido; unas nuevas reemplazan a las anteriores. Lanza
 * `MaterialNoValido` si el PDF no tiene texto (escaneado). Null sin licencia.
 */
async function subirObservaciones({ userId, productCode, buffer, nombre }) {
  const texto = await material.textoDe(buffer);
  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;
  const observaciones = {
    nombre: material.nombreSeguro(nombre || 'observaciones.pdf'),
    subidoAt: new Date().toISOString(),
    texto,
  };
  await enSerie(claveDelDocumento(userId, productCode), () => almacen.guardarObservaciones(proyecto.id, observaciones));
  return {
    nombre: observaciones.nombre,
    subidoAt: observaciones.subidoAt,
    caracteres: texto.length,
    hayDocumento: Boolean(await almacen.leerFichaDeDocumento(proyecto.id).catch(() => null)),
  };
}

/**
 * Una parte de las observaciones para Claude: `{ nombre, subidoAt, parte, partes, texto }`.
 * Null si no subió ninguna.
 */
async function verObservaciones(userId, productCode, parte = 1) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto?.id) return null;
  const guardadas = await almacen.leerObservaciones(proyecto.id).catch(() => null);
  if (!guardadas) return null;
  const partes = material.enPartes(guardadas.texto);
  const n = Math.min(Math.max(1, parte), partes.length);
  return { nombre: guardadas.nombre, subidoAt: guardadas.subidoAt, parte: n, partes: partes.length, texto: partes[n - 1] };
}

/** Los párrafos con lo humanizado en vez del texto del Word: contra eso se cruza el reporte de IA. */
const conTextoVigente = (parrafos, reescritos) => parrafos.map((p) => ({ ...p, texto: textoVigente(p, reescritos) }));

/**
 * El reporte de IA (de Turnitin o de Huella) que se trabaja. Uno guardado antes
 * de retirarlo (6-oct-2026) no trae `fuente` y se sigue ignorando.
 */
async function reporteIaVigente(projectId) {
  const reporte = await almacen.leerReporteIaDeDocumento(projectId).catch(() => null);
  return reporte?.fuente && !reporte.leyendo ? reporte : null;
}

/**
 * Lo humanizado antes de subir el reporte de IA: si el reporte lo sigue
 * marcando, hay que rehacerlo. Lo guardado después ya es la respuesta a ese
 * reporte. Lo humanizado sin fecha es de antes del 11-dic-2026.
 */
const humanizadoAntesDe = (entrada, reporte) => reporte?.id && entrada?.rondaIa != null
  ? entrada?.rondaIa !== reporte.id
  : !entrada?.at || !(Date.parse(entrada.at) >= Date.parse(reporte?.subidoAt ?? ''));

/** El aviso y la prueba pertenecen al Word; solo se heredan con sus reescrituras. */
async function controlDelDocumento(projectId, buffer, { heredar = false, anterior = null } = {}) {
  const guardado = await almacen.leerControlIa(projectId);
  const huellaDocumento = createHash('sha256').update(buffer).digest('hex');
  const anteriorHuella = guardado.huellaDocumento ?? (anterior ? createHash('sha256').update(anterior).digest('hex') : huellaDocumento);
  return { ...(anteriorHuella === huellaDocumento || heredar ? guardado : {}), huellaDocumento };
}

async function conservarReporteIa(projectId, reporte, opciones) {
  try {
    await almacen.guardarEnHistorialIa(projectId, reporte, opciones);
  } catch (error) {
    logger.warn({ err: error, projectId }, 'No se pudo guardar el historial de reportes de IA');
  }
}

async function guardarReporte(projectId, reporte) {
  if (reporte.tipo === 'similitud') return almacen.guardarReporteSimilitud(projectId, reporte);
  await almacen.guardarReporteIaDeDocumento(projectId, reporte);
  await conservarReporteIa(projectId, reporte);
}

/** Conserva el cruce de esta ronda: guardar una tanda no cambia qué marcó el PDF. */
function fijarMarcasIa(reporte, buffer, reescritos) {
  const parrafos = conTextoVigente(documento.leer(buffer), reescritos);
  reporte.marcasDocumento = Object.fromEntries([...reporteIa.cruzar(reporte, parrafos)].map(([id, c]) => [id, c.porcentaje]));
  reporte.huellaDocumento = createHash('sha256').update(buffer).digest('hex');
}

const leerReporteGuardado = (projectId, tipo) =>
  tipo === 'similitud' ? almacen.leerReporteSimilitud(projectId) : almacen.leerReporteIaDeDocumento(projectId);

/**
 * La segunda parte de subir un reporte cuyas hojas vienen como foto: las lee
 * con OCR y guarda sus palabras. Si mientras tanto subió otro reporte del mismo
 * tipo, el nuevo manda; el de IA terminado se conserva solo en su historial.
 */
async function leerLasFotos({ userId, productCode, proyecto, buffer, reporte }) {
  let leido;
  try {
    leido = await reporteIa.leer(buffer, { ocr: true });
  } catch (error) {
    logger.error({ err: error, projectId: proyecto.id }, 'No se pudo leer con OCR el reporte de Turnitin');
  }
  await enSerie(claveDelDocumento(userId, productCode), async () => {
    const actual = await leerReporteGuardado(proyecto.id, reporte.tipo).catch(() => null);
    const terminado = leido
      ? { ...reporte, palabras: leido.palabras, ia: leido.ia }
      : { ...reporte, fallo: 'No se pudo leer el PDF.' };
    delete terminado.leyendo;
    const wordActual = leido && reporte.tipo === 'ia' ? await almacen.leerDocumento(proyecto.id) : null;
    if (wordActual) fijarMarcasIa(terminado, wordActual, await almacen.leerReescritosDeDocumento(proyecto.id));
    if (actual?.id !== reporte.id || actual?.subidoAt !== reporte.subidoAt) {
      // Un OCR antiguo termina después de otro reporte: conserva la ronda sin pisar el vigente.
      if (reporte.tipo === 'ia' && actual) await conservarReporteIa(proyecto.id, terminado, { soloExistente: true });
      return;
    }
    const { leyendo, ...resto } = actual;
    await guardarReporte(
      proyecto.id,
      { ...resto, ...terminado },
    );
    const word = leido && reporte.tipo === 'ia' ? await almacen.leerDocumento(proyecto.id) : null;
    if (word) {
      const parrafos = documento.leer(word);
      await redaccion.recordarVozDelReporte(proyecto, parrafos, reporteIa.cruzar(leido, parrafos));
    }
  });
}

/**
 * Si el reporte de ese tipo sigue en lectura: `{ hojas, minutos }` lo que lleva,
 * `{ fallo }` si la lectura se cortó, o null si ya está listo (o no hay).
 * Una lectura de hace más de media hora se dio por perdida: el servidor se
 * reinició a mitad.
 */
async function lecturaDelReporte(userId, productCode, tipo) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;
  const reporte = await leerReporteGuardado(proyecto.id, tipo).catch(() => null);
  if (!reporte) return null;
  if (reporte.fallo) return { fallo: reporte.fallo };
  if (!reporte.leyendo) return null;
  const minutos = Math.floor((Date.now() - Date.parse(reporte.subidoAt)) / 60_000);
  return minutos > 30 ? { fallo: 'La lectura se interrumpió.' } : { minutos };
}

/** Lo que se puede humanizar: ni títulos, ni tablas, ni referencias, ni rótulos, ni lo bloqueado. */
const humanizable = (parrafo, bloqueados) =>
  !parrafo.nivel &&
  !parrafo.enTabla &&
  !parrafo.referencias &&
  !ROTULO.test(parrafo.texto.trim()) &&
  !bloqueados.has(parrafo.id);

/** Los párrafos humanizables que el reporte marcó, con su porcentaje. */
function parrafosMarcados(parrafos, reporte, buffer) {
  const cruce = reporteIa.cruzar(reporte, parrafos);
  const bloqueados = reescritura.bloqueados(buffer);
  return parrafos
    .filter((p) => cruce.get(p.id)?.marcado && humanizable(p, bloqueados))
    .map((p) => ({ ...p, porcentaje: cruce.get(p.id).porcentaje }));
}

/** Lo que enseña el panel. Null si no hay documento. */
async function fichaDelPanel(proyecto) {
  if (!proyecto?.id) return null;
  const ficha = await almacen.leerFichaDeDocumento(proyecto.id).catch(() => null);
  if (!ficha) return null;
  const citados = await almacen.leerCitasDeDocumento(proyecto.id).catch(() => ({}));
  const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id).catch(() => ({}));
  const similitud = await almacen.leerReporteSimilitud(proyecto.id).catch(() => null);
  const delIa = await reporteIaVigente(proyecto.id);
  const observaciones = await almacen.leerObservaciones(proyecto.id).catch(() => null);
  return {
    nombre: ficha.nombre,
    subidoAt: ficha.subidoAt,
    parrafos: ficha.parrafos,
    palabras: ficha.palabras,
    citados: Object.keys(citados).length,
    humanizados: Object.keys(reescritos).length,
    reporteSimilitud: fichaDelReporte(similitud),
    reporteIa: fichaDelReporte(delIa),
    observaciones: observaciones ? { nombre: observaciones.nombre, subidoAt: observaciones.subidoAt } : null,
  };
}

const fichaDelReporte = (reporte) =>
  reporte
    ? {
        nombre: reporte.nombre,
        subidoAt: reporte.subidoAt,
        porcentaje: reporte.porcentaje ?? null,
        ...(reporte.fuente ? { fuente: reporte.fuente } : {}),
        ...(reporte.leyendo ? { leyendo: true } : {}),
        ...(reporte.tipo === 'similitud' ? { desglose: reporte.desglose ?? null, fuentes: reporte.fuentes ?? [] } : {}),
      }
    : null;

/** La ficha del documento subido sin leer el Word: para decir cuál hay. Null si no hay. */
async function fichaDe(userId, productCode) {
  return fichaDelPanel(await projectRepository.buscar(userId, productCode));
}

/**
 * Una tanda de párrafos para Claude, desde el número `desde`.
 *
 * Los ya citados salen con sus marcas y los humanizados con su texto nuevo: así,
 * en una conversación nueva, Claude ve por dónde iba en vez de volver a empezar,
 * y la segunda ronda del humanizador audita lo que escribió la primera. Un
 * párrafo partido en dos sale con [APARTE] donde va el corte.
 */
function ver(userId, productCode, opciones = {}) {
  return enSerie(claveDelDocumento(userId, productCode), () => verEnSuTurno(userId, productCode, opciones));
}

async function verEnSuTurno(userId, productCode, { desde = 1, soloMarcados = false, reporte: tipoReporte = 'ia', insistir = false, saltar = [], sinMaterial = false, pausarGenerico = true } = {}) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;

  const { proyecto, buffer } = cargado;
  const ficha = await almacen.leerFichaDeDocumento(proyecto.id);
  const citados = await almacen.leerCitasDeDocumento(proyecto.id);
  const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id);
  const similitud = await almacen.leerReporteSimilitud(proyecto.id);
  const parrafos = documento.leer(buffer);
  const bloqueados = reescritura.bloqueados(buffer);
  const prosaParaAviso = () => parrafos
    .filter((p) => humanizable(p, bloqueados) && p.texto.trim().split(/\s+/).length >= MINIMO_PARA_HUMANIZAR)
    .map((p) => ({ ...p, texto: citados[p.id] ?? textoVigente(p, reescritos) }));

  const comun = {
    nombre: ficha?.nombre ?? 'documento.docx',
    subidoAt: ficha?.subidoAt ?? null,
    total: parrafos.length,
    primero: parrafos[0]?.id ?? 1,
    ultimo: parrafos.at(-1)?.id ?? 1,
    citados: Object.keys(citados).length,
    humanizados: Object.keys(reescritos).length,
    norma: normaDe(proyecto),
    reporteSimilitud: fichaDelReporte(similitud),
  };

  // Lo resaltado en rojo se trabaja como un reporte más. Para humanizar sin
  // decir cómo («ia», de antes de retirar ese reporte), lo marcado es lo rojo:
  // es lo único que el tesista dejó dicho; si no hay rojo, toda la prosa.
  const enRojo = parrafos.filter((p) => p.rojo.length > 0 && humanizable(p, bloqueados)).length;
  comun.enRojo = enRojo;
  // Con un reporte de IA subido (Turnitin o Huella, 11-dic-2026), lo marcado es lo que marcó,
  // cruzado con el texto vigente. Si no hay reporte o no cuadra con este Word, como antes.
  const conReporteIa = soloMarcados && tipoReporte === 'ia' ? await reporteIaVigente(proyecto.id) : null;
  if (soloMarcados && pausarGenerico && (tipoReporte === 'todo' || (tipoReporte === 'ia' && (conReporteIa || enRojo === 0)))) {
    const estado = await controlDelDocumento(proyecto.id, buffer);
    // Lo guardado con material del tesista no cuenta como decisión de seguir sin él con el resto.
    const sinPausar = Object.values(reescritos).some((r) => !r.material);
    if (!sinPausar && !estado.genericoAvisado && !estado.sinMaterial && controlIa.textoGenerico(prosaParaAviso())) {
      if (sinMaterial && estado.genericoPausaMostrada) {
        estado.sinMaterial = true;
      } else {
        estado.genericoPausaMostrada = true;
        await almacen.guardarControlIa(proyecto.id, estado);
        return { nombre: comun.nombre, tipoReporte: conReporteIa ? 'ia' : 'todo', avisoGenerico: true };
      }
      await almacen.guardarControlIa(proyecto.id, estado);
    }
  }
  if (conReporteIa) {
    if (!conReporteIa.marcasDocumento || conReporteIa.huellaDocumento !== createHash('sha256').update(buffer).digest('hex')) {
      fijarMarcasIa(conReporteIa, buffer, reescritos);
      conReporteIa.humanizadosAntes = Object.keys(reescritos).filter((id) => humanizadoAntesDe(reescritos[id], conReporteIa)).map(Number);
      conReporteIa.id ??= randomUUID();
      await guardarReporte(proyecto.id, conReporteIa);
    }
    const estado = await controlDelDocumento(proyecto.id, buffer);
    estado.modo = 'ia';
    const marcados = parrafos.filter((p) => conReporteIa.marcasDocumento[p.id] != null && conReporteIa.marcasDocumento[p.id] >= reporteIa.UMBRAL_MARCADO && humanizable(p, bloqueados));
    const seleccion = controlIa.seleccionar(parrafos, marcados, reescritos, conReporteIa, estado, insistir, saltar);
    await almacen.guardarControlIa(proyecto.id, estado);
    const leido = verMarcados(conTextoVigente(parrafos, reescritos), conReporteIa, {
      citados,
      reescritos,
      bloqueados,
      desde,
      seleccion,
    });
    if (leido.marcados > 0 || seleccion.fase) {
      const historial = await almacen.leerHistorialIa(proyecto.id).catch(() => []);
      return { ...comun, tipoReporte: 'ia', reporteIa: fichaDelReporte(conReporteIa), ...leido, pruebaIa: seleccion,
        avisoGenerico: false, rondasIa: historial.filter((r) => !r.leyendo && !r.fallo).map((r) => r.porcentaje) };
    }
  }
  if (tipoReporte === 'ia') tipoReporte = enRojo > 0 ? 'rojo' : 'todo';
  // Una prueba reservada en IA no cambia las respuestas de rojo, todo o similitud.
  if (soloMarcados && tipoReporte !== 'ia') {
    const estado = await controlDelDocumento(proyecto.id, buffer);
    if (estado.modo === 'ia') {
      estado.modo = tipoReporte;
      await almacen.guardarControlIa(proyecto.id, estado);
    }
  }
  if (soloMarcados && tipoReporte === 'rojo') {
    return { ...comun, tipoReporte: 'rojo', ...verRojo(parrafos, { citados, reescritos, bloqueados, desde }) };
  }

  // Sin reporte ni rojo: toda la prosa que aún no se humanizó, por el mismo
  // camino rápido. La voz es la que ya se guardó (del avance o de un reporte).
  if (soloMarcados && tipoReporte === 'todo') {
    const voz = await almacen.leerVoz(proyecto.id).catch(() => null);
    return {
      ...comun,
      tipoReporte,
      ...verTodo(parrafos, { citados, reescritos, bloqueados, desde }),
      voz: voz?.parrafos ?? [],
      avisoGenerico: false,
    };
  }

  // El de similitud: lo que marcó y aún no se reescribió.
  if (soloMarcados && tipoReporte === 'similitud' && similitud) {
    return { ...comun, tipoReporte, ...verMarcados(parrafos, similitud, { citados, reescritos, bloqueados, desde }) };
  }

  const lineas = [];
  let largo = 0;
  let siguiente = null;

  for (const parrafo of parrafos) {
    if (parrafo.id < desde) continue;
    if (largo >= POR_TANDA) {
      siguiente = parrafo.id;
      break;
    }
    const marca = [
      parrafo.nivel ? `[Título ${parrafo.nivel}]` : null,
      parrafo.enTabla ? '[tabla]' : null,
      parrafo.referencias ? '[referencias]' : null,
      reescritos[parrafo.id] ? '[humanizado]' : null,
      citados[parrafo.id] ? '[citado]' : null,
      bloqueados.has(parrafo.id) && !parrafo.nivel && !parrafo.enTabla ? '[no se reescribe]' : null,
      parrafo.rojo.length > 0 ? (todoEnRojo(parrafo) ? '[en rojo]' : '[en parte en rojo]') : null,
    ].filter(Boolean);
    const vigente = (citados[parrafo.id] ?? textoVigente(parrafo, reescritos)).replace(/\s*\n\s*\n\s*/g, ' [APARTE] ');
    const linea = `¶${parrafo.id}${marca.length ? ` ${marca.join(' ')}` : ''} ${vigente}`;
    lineas.push(linea);
    largo += linea.length;
  }

  return { ...comun, lineas, siguiente };
}

/**
 * Solo lo que Turnitin marcó y todavía no se humanizó, por tandas, con la voz
 * del autor en la primera: dos párrafos que el reporte dio limpios.
 *
 * Lo ya humanizado no vuelve a salir, así que la tanda siguiente se pide
 * volviendo a llamar sin número. `desde` solo sirve para saltar.
 */
function verMarcados(parrafos, reporte, { citados, reescritos, bloqueados, desde, seleccion }) {
  const cruce = reporteIa.cruzar(reporte, parrafos);
  const esSimilitud = reporte.tipo === 'similitud';
  if (!esSimilitud && reporte.marcasDocumento) {
    for (const [id, porcentaje] of Object.entries(reporte.marcasDocumento)) {
      cruce.set(Number(id), { porcentaje, marcado: porcentaje !== null && porcentaje >= reporteIa.UMBRAL_MARCADO });
    }
  }
  const cuenta = (c) => (esSimilitud ? reporteIa.marcadoEnSimilitud(c) : c?.marcado);
  const marcados = parrafos.filter((p) => cuenta(cruce.get(p.id)) && humanizable(p, bloqueados));
  // Lo ya reescrito vuelve si no pasa el control de hoy: al volver a subir el mismo Word se heredaban
  // las reescrituras de una ronda con reglas viejas y no se tocaban más (7-dic-2026, 21 % → 18 %).
  const noBasta = (p) =>
    esSimilitud &&
    Boolean(
      exigente.motivo(p.texto, reescritos[p.id].texto, {
        intocables: reescritos[p.id].intocables,
        halladas: cruce.get(p.id).tramos,
      }),
    );
  // El de IA (11-dic-2026): lo humanizado antes de subirlo vuelve si el reporte lo sigue marcando.
  const otraVezIa = (p) => !esSimilitud && humanizadoAntesDe(reescritos[p.id], reporte);
  const pendientes = marcados.filter((p) => (!reescritos[p.id] || noBasta(p) || otraVezIa(p)) && p.id >= desde &&
    (esSimilitud || !reescritos[p.id] || !seleccion || seleccion.permitidos.has(p.id)));

  const lineas = [];
  let largo = 0;
  let siguiente = null;
  for (const parrafo of pendientes) {
    if (largo >= POR_TANDA_MARCADOS) {
      siguiente = parrafo.id;
      break;
    }
    const cita = citados[parrafo.id] ? ' [citado]' : '';
    // Se reescribe desde el original, que es contra lo que mide el control.
    const otraVez = !reescritos[parrafo.id]
      ? ''
      : esSimilitud
        ? ' [ya reescrito, pero sigue cerca de la fuente: hazlo de nuevo]'
        : ' [ya humanizado, pero el reporte lo sigue marcando: reescríbelo otra vez desde la idea, distinto a como está]';
    const dePrueba = seleccion?.fase === 'prueba' && seleccion.ids.includes(parrafo.id) ? ' [prueba de reescritura]' : '';
    const linea = `¶${parrafo.id} (${cruce.get(parrafo.id).porcentaje} % ${esSimilitud ? 'coincide' : 'IA'})${cita}${otraVez}${dePrueba}${esSimilitud ? reporteIa.lineaDeTramos(cruce.get(parrafo.id)) : ''} ${citados[parrafo.id] ?? parrafo.texto}`;
    lineas.push(linea);
    largo += linea.length;
  }

  // Dos párrafos suyos que Turnitin dio limpios: la voz que hay que imitar.
  const voz = parrafos
    .filter((p) => cruce.get(p.id)?.porcentaje === 0 && humanizable(p, bloqueados) && p.texto.trim().split(/\s+/).length >= 50)
    .slice(0, 2)
    .map((p) => p.texto.slice(0, 1200));

  return { lineas, siguiente, voz, marcados: marcados.length, pendientes: pendientes.length };
}

/** Párrafos de menos palabras no entran en «todo»: rótulos, ítems de lista, pies. */
const MINIMO_PARA_HUMANIZAR = 12;

/**
 * Toda la prosa del Word que todavía no se humanizó, por tandas: el camino
 * rápido sin reporte. Deja fuera títulos, tablas, referencias, lo que no se
 * puede reescribir y los párrafos muy cortos.
 */
function verTodo(parrafos, { citados, reescritos, bloqueados, desde }) {
  const prosa = parrafos.filter(
    (p) => humanizable(p, bloqueados) && p.texto.trim().split(/\s+/).length >= MINIMO_PARA_HUMANIZAR,
  );
  const pendientes = prosa.filter((p) => !reescritos[p.id] && p.id >= desde);

  const lineas = [];
  let largo = 0;
  let siguiente = null;
  for (const parrafo of pendientes) {
    if (largo >= POR_TANDA_MARCADOS) {
      siguiente = parrafo.id;
      break;
    }
    const cita = citados[parrafo.id] ? ' [citado]' : '';
    const linea = `¶${parrafo.id}${cita} ${citados[parrafo.id] ?? parrafo.texto}`;
    lineas.push(linea);
    largo += linea.length;
  }
  return { lineas, siguiente, marcados: prosa.length, pendientes: pendientes.length };
}

/** Letras y cifras de un texto: lo que cuenta para saber cuánto del párrafo está en rojo. */
const letras = (texto) => String(texto).replace(/[^\p{L}\p{N}]/gu, '').length;

/** Casi todo el párrafo en rojo: se reescribe entero, sin fijarse en los tramos. */
const todoEnRojo = (parrafo) =>
  parrafo.rojo.reduce((suma, [a, b]) => suma + letras(parrafo.texto.slice(a, b)), 0) >= 0.9 * letras(parrafo.texto);

/** Los tramos en rojo de un párrafo, como los lee Claude: «…» · «…». */
const tramosEnRojo = (parrafo) => parrafo.rojo.map(([a, b]) => `«${parrafo.texto.slice(a, b).trim()}»`).join(' · ');

/**
 * Lo que el tesista resaltó en rojo en su Word y todavía no se humanizó.
 *
 * Es su reporte de Turnitin hecho a mano, y se lee igual que el de verdad. Si
 * solo una parte del párrafo está en rojo, la línea dice cuál: se reescribe
 * eso y el resto se copia tal cual. La voz sale de lo que resaltó en amarillo,
 * que es lo que escribió él.
 */
function verRojo(parrafos, { citados, reescritos, bloqueados, desde }) {
  const marcados = parrafos.filter((p) => p.rojo.length > 0 && humanizable(p, bloqueados));
  const pendientes = marcados.filter((p) => !reescritos[p.id] && p.id >= desde);

  const lineas = [];
  let largo = 0;
  let siguiente = null;
  for (const parrafo of pendientes) {
    if (largo >= POR_TANDA_MARCADOS) {
      siguiente = parrafo.id;
      break;
    }
    const cuanto = todoEnRojo(parrafo) ? '(todo en rojo)' : `(en rojo SOLO: ${tramosEnRojo(parrafo)})`;
    const cita = citados[parrafo.id] ? ' [citado]' : '';
    const linea = `¶${parrafo.id} ${cuanto}${cita} ${citados[parrafo.id] ?? parrafo.texto}`;
    lineas.push(linea);
    largo += linea.length;
  }

  const voz = parrafos
    .filter((p) => p.rojo.length === 0 && p.amarillo.length > 0 && humanizable(p, bloqueados))
    .map((p) => p.amarillo.map(([a, b]) => p.texto.slice(a, b).trim()).join(' '))
    .filter((t) => t.split(/\s+/).length >= 40)
    .slice(0, 2)
    .map((t) => t.slice(0, 1200));

  return { lineas, siguiente, voz, marcados: marcados.length, pendientes: pendientes.length };
}

/**
 * Guarda las marcas de los párrafos que manda Claude.
 *
 * Cada párrafo se acepta o se rechaza por separado, con su motivo: uno con una
 * comilla cambiada no puede tumbar los otros treinta de la misma llamada. Una
 * clave que no es de ninguna fuente suya se rechaza aquí y no al descargar,
 * que es cuando ya nadie está mirando.
 *
 * Un párrafo mandado sin marcas quita las que tenía.
 */
function citar(userId, productCode, marcados) {
  return enSerie(claveDelDocumento(userId, productCode), () => citarEnSuTurno(userId, productCode, marcados));
}

async function citarEnSuTurno(userId, productCode, marcados) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;

  const { proyecto, buffer } = cargado;
  const parrafos = new Map(documento.leer(buffer).map((p) => [p.id, p]));
  const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id);

  const claves = [...new Set(marcados.flatMap((m) => citas.clavesDe(String(m.texto ?? ''))))];
  const fuentes = claves.length > 0 ? await referenceService.porClaves(claves, userId) : [];
  const conocidas = new Set(fuentes.map((f) => f.ref));

  const citados = await almacen.leerCitasDeDocumento(proyecto.id);
  const rechazados = [];
  let guardados = 0;

  for (const { p, texto: tal } of marcados) {
    const parrafo = parrafos.get(Number(p));
    if (!parrafo) {
      rechazados.push({ p, motivo: 'no hay ningún párrafo con ese número' });
      continue;
    }

    // Si está humanizado, las marcas van sobre su texto nuevo, con sus partes.
    const texto = reescritura.conApartes(tal);
    const motivo = documento.comprobar(textoVigente(parrafo, reescritos), texto);
    if (motivo) {
      rechazados.push({ p, motivo });
      continue;
    }

    const desconocidas = citas.clavesDe(texto).filter((clave) => !conocidas.has(clave));
    if (desconocidas.length > 0) {
      rechazados.push({
        p,
        motivo:
          `${desconocidas.join(', ')} no es la clave de ninguna fuente suya ni de la biblioteca de ` +
          'Acosta. Usa solo claves que te haya dado una búsqueda',
      });
      continue;
    }

    if (contarMarcas(texto) + contarFaltas(texto) === 0) delete citados[parrafo.id];
    else citados[parrafo.id] = texto;
    guardados += 1;
  }

  await almacen.guardarCitasDeDocumento(proyecto.id, citados);

  const todos = Object.values(citados);
  return {
    guardados,
    rechazados,
    parrafos: todos.length,
    citas: todos.reduce((suma, t) => suma + contarMarcas(t), 0),
    faltas: todos.reduce((suma, t) => suma + contarFaltas(t), 0),
    norma: normaDe(proyecto),
  };
}

/**
 * Guarda los párrafos que humanizó Claude, con el visto bueno del tesista.
 *
 * Cada uno se acepta o se rechaza por separado y con su motivo, como las citas.
 * Se compara SIEMPRE con el texto del Word, no con la ronda anterior: tres
 * rondas no pueden ir alejando las cifras o los apellidos poco a poco.
 *
 * Un párrafo citado tiene que traer las mismas marcas, cada una con su
 * afirmación; uno sin citas no puede traer marcas nuevas, que es trabajo de
 * `citar`. Mandar el texto del Word tal cual, o pedirlo en `deshacer`, lo
 * devuelve a como estaba.
 */
function humanizar(userId, productCode, cambios, deshacer, opciones = {}) {
  return enSerie(claveDelDocumento(userId, productCode), () =>
    humanizarEnSuTurno(userId, productCode, cambios ?? [], deshacer ?? [], opciones),
  );
}

/** Huella mide desde 20 palabras (como `es_prosa` de su motor): lo más corto no se le manda. */
const MINIMO_PARA_HUELLA = 20;
/** Veces que se le pide rehacer un mismo párrafo por Huella: una. Pulir de más sube la IA. */
const VECES_POR_HUELLA = 1;

/** Un párrafo que Huella dio como IA y que todavía se puede rehacer por eso. */
const pideHuellaRehacer = (entrada) =>
  Boolean(entrada?.huellaAlta) && (entrada.huellaVeces ?? 0) <= VECES_POR_HUELLA;

/**
 * Mide con Huella los párrafos guardados en esta llamada (11-dic-2026), cada uno
 * con el final del anterior y el comienzo del siguiente, en su texto vigente.
 * Anota en cada uno su probabilidad y cuántas veces salió alto, y devuelve
 * `{ medidos, altos, siguen }` (altos: a rehacer; siguen: ya se rehicieron una
 * vez y Huella los sigue viendo), o null si Huella no respondió.
 */
async function medirConHuella(parrafos, reescritos, nuevos, bloqueados) {
  if (nuevos.length === 0 || !huella.configurado()) return null;
  const prosa = parrafos.filter((p) => humanizable(p, bloqueados) && p.texto.trim().split(/\s+/).length >= 8);
  const vigente = (p) => quitarMarcas(textoVigente(p, reescritos)).replace(/\s*\n\s*\n\s*/g, ' ');
  const pedidos = [];
  for (const id of nuevos) {
    const k = prosa.findIndex((p) => p.id === id);
    if (k < 0) continue;
    const texto = vigente(prosa[k]);
    if (texto.split(/\s+/).length < MINIMO_PARA_HUELLA) continue;
    pedidos.push({
      id,
      texto,
      antes: k > 0 ? vigente(prosa[k - 1]) : '',
      despues: k + 1 < prosa.length ? vigente(prosa[k + 1]) : '',
    });
  }
  if (pedidos.length === 0) return null;
  const medido = await huella.puntuar(pedidos.map(({ texto, antes, despues }) => ({ texto, antes, despues })));
  if (!medido) return null;

  const altos = [];
  const siguen = [];
  pedidos.forEach(({ id }, i) => {
    const p = medido.p[i];
    const entrada = reescritos[id];
    entrada.huella = Math.round(p * 100) / 100;
    if (p >= medido.cuenta) {
      entrada.huellaAlta = true;
      entrada.huellaVeces = (entrada.huellaVeces ?? 0) + 1;
      (entrada.huellaVeces <= VECES_POR_HUELLA ? altos : siguen).push({ p: id, probabilidad: entrada.huella });
    } else {
      delete entrada.huellaAlta;
    }
  });
  return { medidos: pedidos.length, altos, siguen };
}

/**
 * `{ estricto: true }` (ChatGPT): los moldes que a Claude se le avisan aquí se
 * rechazan, porque ChatGPT recibía los avisos y no corregía ninguno (prueba del
 * 9-dic-2026). Ver `controles.rechazoDeMolde`.
 */
async function humanizarEnSuTurno(userId, productCode, cambios, deshacer, { estricto = false } = {}) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;

  const { proyecto, buffer } = cargado;
  const parrafos = new Map(documento.leer(buffer).map((p) => [p.id, p]));
  const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id);
  const citados = await almacen.leerCitasDeDocumento(proyecto.id);
  const probar = reescritura.probador(buffer);
  // Lo que marcó el reporte de similitud tiene que quedar lejos de su texto de antes (7-dic-2026).
  const similitud = await almacen.leerReporteSimilitud(proyecto.id).catch(() => null);
  const cruceSimilitud = similitud ? reporteIa.cruzar(similitud, [...parrafos.values()]) : null;
  // Lo que el reporte de IA sigue marcando de lo ya humanizado se rehace (11-dic-2026).
  const delIa = await reporteIaVigente(proyecto.id);
  const cruceIa = delIa ? reporteIa.cruzar(delIa, conTextoVigente([...parrafos.values()], reescritos)) : null;
  const marcadoPorIa = (id) => delIa?.marcasDocumento
    ? delIa.marcasDocumento[id] != null && delIa.marcasDocumento[id] >= reporteIa.UMBRAL_MARCADO
    : Boolean(cruceIa?.get(id)?.marcado);
  const estadoIa = delIa ? await controlDelDocumento(proyecto.id, buffer) : {};

  const rechazados = [];
  const avisos = [];
  const nuevos = [];
  const porCitar = [];
  let guardados = 0;
  let deshechos = 0;

  // ChatGPT, en la segunda pasada, «pule» párrafos ya limpios y los deja con tono de manual:
  // de «*%» a 26 % en Turnitin (prueba G3, 10-dic-2026). En modo estricto solo se rehace lo ya
  // humanizado que tiene algo que corregir.
  const enConjunto = estricto
    ? new Set(
        controles
          .avisosDeConjunto(Object.entries(reescritos).map(([id, r]) => [id, r.texto]))
          .flatMap((a) => [...a.matchAll(/¶(\d+)/g)].map((m) => m[1])),
      )
    : new Set();
  const tieneQueCorregir = (id, parrafo) => {
    const previo = reescritos[id].texto;
    if (parrafo.rojo.length > 0 || enConjunto.has(String(id))) return true;
    if (pideHuellaRehacer(reescritos[id])) return true;
    if (marcadoPorIa(id) && humanizadoAntesDe(reescritos[id], delIa)) return true;
    if (controles.avisosDelParrafo(id, parrafo.texto, previo).length > 0) return true;
    if (controles.rechazoDeMolde(parrafo.texto, previo)) return true;
    const cruce = cruceSimilitud?.get(id);
    return Boolean(
      reporteIa.marcadoEnSimilitud(cruce) &&
        exigente.motivo(parrafo.texto, previo, { intocables: reescritos[id].intocables, halladas: cruce.tramos }),
    );
  };

  for (const p of deshacer) {
    const id = Number(p);
    if (!reescritos[id]) {
      rechazados.push({ p, motivo: 'no estaba humanizado' });
      continue;
    }
    // Sus citas se guardaron sobre el texto nuevo y en el original no caben.
    if (citados[id] && documento.comprobar(parrafos.get(id)?.texto ?? '', citados[id]) !== null) {
      rechazados.push({
        p,
        motivo:
          'tiene citas puestas sobre el texto humanizado: para devolverlo al original, mándalo en ' +
          '"parrafos" con el texto del Word tal cual y las marcas en su sitio',
      });
      continue;
    }
    delete reescritos[id];
    deshechos += 1;
  }

  for (const { p, texto: tal, intocables, material: aportado } of cambios) {
    const id = Number(p);
    const parrafo = parrafos.get(id);
    const rechazar = (motivo) => rechazados.push({ p, motivo });

    if (!parrafo) {
      rechazar('no hay ningún párrafo con texto con ese número');
      continue;
    }
    if (parrafo.nivel) {
      rechazar('es un título: los títulos no se humanizan');
      continue;
    }
    if (parrafo.enTabla) {
      rechazar('está dentro de una tabla: las tablas no se tocan');
      continue;
    }
    if (parrafo.referencias) {
      rechazar('está en la lista de referencias, que no se humaniza');
      continue;
    }
    if (ROTULO.test(parrafo.texto.trim())) {
      rechazar('es el rótulo o la nota de una tabla o de una figura, que no se humaniza');
      continue;
    }

    const texto = reescritura.conApartes(tal);
    const antes = marcasDe(citados[id]);
    const despues = marcasDe(texto);
    if (antes.join(' ') !== despues.join(' ')) {
      rechazar(
        antes.length > 0
          ? `el párrafo lleva las marcas ${antes.join(' ')} y el texto nuevo trae ` +
              `${despues.join(' ') || 'ninguna'}: cada marca viaja con su afirmación, sin borrarla ni añadir otra`
          : 'trae marcas de cita y el párrafo no tenía ninguna: para citar, usa "citar_mi_documento"',
      );
      continue;
    }

    const limpio = quitarMarcas(texto);
    const comoElOriginal =
      reescritura.partesDe(limpio).length === 1 && documento.esqueleto(limpio) === documento.esqueleto(parrafo.texto);

    if (comoElOriginal) {
      if (reescritos[id]) {
        delete reescritos[id];
        deshechos += 1;
      }
      if (antes.length > 0) citados[id] = texto;
      guardados += 1;
      continue;
    }

    if (estricto && reescritos[id] && !tieneQueCorregir(id, parrafo)) {
      rechazar(
        'ya está humanizado y no tiene nada que corregir: pulir otra vez un párrafo limpio sube la IA (en la ' +
          'prueba pasó de «*%» a 26 %). Se queda como está; rehaz solo los que salgan con aviso o los que el ' +
          'tesista resalte en rojo en su Word y vuelva a subir',
      );
      continue;
    }

    // El material ya guardado con el párrafo sigue valiendo si se retoca después.
    const material = aportado?.length ? aportado : reescritos[id]?.material;
    const declarado = reescritura.materialDeclarado(material);
    if (declarado.motivo) {
      rechazar(declarado.motivo);
      continue;
    }
    const motivo = reescritura.comprobarReescritura(parrafo.texto, limpio, { material: declarado.texto });
    if (motivo) {
      rechazar(motivo);
      continue;
    }
    if (reporteIa.marcadoEnSimilitud(cruceSimilitud?.get(id))) {
      const lejos = exigente.motivo(parrafo.texto, limpio, { intocables, halladas: cruceSimilitud.get(id).tramos });
      if (lejos) {
        rechazar(lejos);
        continue;
      }
    }

    if (estricto) {
      const molde = controles.rechazoDeMolde(parrafo.texto, limpio);
      if (molde) {
        rechazar(molde);
        continue;
      }
    }

    const prueba = probar(id, limpio);
    if (prueba.motivo) {
      rechazar(`${prueba.motivo}: ese párrafo lo tiene que cambiar el tesista en su Word`);
      continue;
    }

    const veces = reescritos[id]?.huellaVeces;
    const pruebaIa = estadoIa.modo === 'ia' && estadoIa.prueba?.ids.includes(id) && estadoIa.prueba.reporte === (delIa?.id ?? delIa?.subidoAt)
      ? estadoIa.prueba.reporte : reescritos[id]?.pruebaIa;
    reescritos[id] = {
      ...(veces ? { huellaVeces: veces } : {}),
      ...(pruebaIa ? { pruebaIa } : {}),
      ...(delIa ? { rondaIa: delIa.id } : {}),
      original: parrafo.texto,
      texto: limpio,
      // Cuándo: lo humanizado antes de un reporte de IA que lo sigue marcando se vuelve a pedir.
      at: new Date().toISOString(),
      // Para no volver a pedir un párrafo que pasó con un tramo que no se puede cambiar.
      ...(intocables?.length ? { intocables } : {}),
      // De dónde salió lo que no estaba en su Word: lo declara el modelo, el servidor no lo verifica.
      ...(material?.length ? { material } : {}),
    };
    if (material?.some((m) => m.tipo === 'fuente') && antes.length === 0) porCitar.push(id);
    if (antes.length > 0) citados[id] = texto;
    guardados += 1;
    nuevos.push(id);
    // En rojo solo una parte: lo demás se copia tal cual y no cuenta como sin reescribir.
    const aCambiar = parrafo.rojo.length > 0 && !todoEnRojo(parrafo) ? parrafo.rojo : null;
    avisos.push(...controles.avisosDelParrafo(id, parrafo.texto, limpio, aCambiar));
    if (prueba.notas) {
      avisos.push(`¶${id} tiene llamadas a nota al pie: que compruebe en su Word que siguen detrás de la palabra correcta`);
    }
  }

  const bloqueados = reescritura.bloqueados(buffer);
  const conHuella = await medirConHuella([...parrafos.values()], reescritos, nuevos, bloqueados);

  await almacen.guardarReescritosDeDocumento(proyecto.id, reescritos);
  await almacen.guardarCitasDeDocumento(proyecto.id, citados);

  const todos = Object.values(reescritos);
  // Cierres de molde repetidos y el dato del párrafo de al lado: solo se ven en el conjunto.
  if (guardados > 0) {
    avisos.push(...controles.avisosDeConjunto(Object.entries(reescritos).map(([id, r]) => [id, r.texto, r.original])));
  }
  const enRojo = [...parrafos.values()].filter((p) => p.rojo.length > 0 && humanizable(p, bloqueados));
  // Como en `ver`: lo marcado es lo del reporte de IA, si cuadra con este Word, y si no, lo que resaltó en rojo.
  const porIa = cruceIa ? [...parrafos.values()].filter((p) => marcadoPorIa(p.id) && humanizable(p, bloqueados)) : [];
  const marcados = porIa.length > 0 ? porIa : enRojo.length > 0 ? enRojo : null;
  const pendiente = (p) => !reescritos[p.id] || (porIa.length > 0 && humanizadoAntesDe(reescritos[p.id], delIa));
  const pruebaIa = delIa && estadoIa.modo === 'ia' && estadoIa.prueba
    ? controlIa.seleccionar([...parrafos.values()], porIa, reescritos, delIa, estadoIa) : null;
  return {
    guardados,
    deshechos,
    rechazados,
    avisos,
    humanizados: todos.length,
    partidos: todos.filter((r) => reescritura.partesDe(r.texto).length > 1).length,
    // Sobre todo lo humanizado, no sobre esta tanda: el tic aparece entre tandas.
    muletillas: guardados > 0 ? controles.muletillas(todos.map((r) => r.texto)) : [],
    marcadosPendientes: marcados ? marcados.filter(pendiente).length : null,
    marcadosPor: porIa.length > 0 ? 'ia' : marcados ? 'rojo' : null,
    huella: conHuella,
    pruebaIa,
    porCitar,
  };
}

/** «Tesis final (v3).docx» → «tesis-final-v3-con-referencias-2026-09-14.docx». */
function nombreCitado(nombre, sufijo = 'con-referencias') {
  const base = String(nombre ?? 'documento')
    .replace(/\.docx$/i, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .toLowerCase();
  return `${base || 'documento'}-${sufijo}-${new Date().toISOString().slice(0, 10)}.docx`;
}

/**
 * El Word del tesista con lo humanizado, las citas y la lista puestas, en la norma de hoy.
 *
 * Lanza `documento.NormaConNotas` si hay citas y la norma del proyecto es de
 * notas al pie. Si solo se humanizó, la norma no importa.
 */
async function armar(userId, productCode) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;

  const { proyecto } = cargado;
  const ficha = await almacen.leerFichaDeDocumento(proyecto.id);
  const reescritos = await almacen.leerReescritosDeDocumento(proyecto.id);
  const citados = await almacen.leerCitasDeDocumento(proyecto.id);
  const claves = [...new Set(Object.values(citados).flatMap((t) => citas.clavesDe(t)))];
  const fuentes = claves.length > 0 ? await referenceService.porClaves(claves, userId) : [];
  const recursos = Object.keys(citados).length > 0 ? normas.recursosDe(proyecto.estiloCitas) : null;

  let hecho;
  try {
    hecho = await wordPool.ejecutar('documento', {
      buffer: cargado.buffer, reescritos, citados, fuentes,
      estiloCitas: proyecto.estiloCitas, idiomaCitas: proyecto.idiomaCitas, recursos,
    });
  } catch (error) {
    // Las rutas distinguen esta clase con instanceof, también al volver del worker.
    const clase = { NormaConNotas: documento.NormaConNotas, DocumentoNoValido: documento.DocumentoNoValido }[error.name];
    if (clase) Object.setPrototypeOf(error, clase.prototype);
    throw error;
  }
  const { tieneCitas, ...resultado } = hecho;
  return {
    ...resultado,
    nombreArchivo: nombreCitado(ficha?.nombre, tieneCitas ? 'con-referencias' : hecho.humanizados > 0 ? 'revisado' : 'guardado'),
  };
}

/** El enlace para descargarlo desde la conversación. Null si no subió ninguno. */
async function enlace(userId, productCode) {
  const cargado = await cargar(userId, productCode);
  if (!cargado) return null;
  return { ...descarga.enlace({ userId, productCode, que: 'documento' }), norma: normaDe(cargado.proyecto) };
}

/**
 * Una línea para el panorama que lee Claude al empezar, o null si no subió nada.
 *
 * Sin ella, quien sube su tesis y abre una conversación nueva diciendo «ya la
 * subí» se encuentra con un Claude que no sabe de qué le habla.
 */
async function aviso(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  const ficha = await fichaDelPanel(proyecto);
  if (!ficha) return null;
  return (
    `DOCUMENTO SUBIDO: «${ficha.nombre}», ${ficha.parrafos} párrafos, ${ficha.citados} ya con citas y ` +
    `${ficha.humanizados} humanizados. Si pide que lo cites, que le pongas las referencias o que lo ` +
    'humanices, empieza con "ver_mi_documento": se trabaja sobre ese Word, no sobre una copia.' +
    (ficha.reporteSimilitud
      ? ` Tiene subido su reporte de similitud (${ficha.reporteSimilitud.porcentaje ?? '?'} %): para bajarla, ` +
        '"ver_lo_marcado" con "reporte": "similitud".'
      : '') +
    (ficha.reporteIa
      ? ` Tiene subido su reporte de IA de ${ficha.reporteIa.fuente === 'huella' ? 'Huella IA' : 'Turnitin'} ` +
        `(${ficha.reporteIa.porcentaje ?? '*'} %): para humanizar solo lo marcado, de una vez, "ver_lo_marcado" ` +
        'con "reporte": "ia".'
      : '')
  );
}

module.exports = {
  aviso,
  subir,
  subirReporte,
  subirObservaciones,
  verObservaciones,
  lecturaDelReporte,
  quitar,
  fichaDelPanel,
  fichaDe,
  textoParaElTema,
  ver,
  citar,
  humanizar,
  armar,
  enlace,
  nombreCitado,
  partirCitado,
  POR_TANDA,
};
