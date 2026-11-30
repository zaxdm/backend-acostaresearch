'use strict';

/**
 * El avance de su tesis, su artículo o su informe, subido desde el panel.
 *
 * No es el documento que Claude cita o humaniza (`documento.service`): ese se
 * sube por el enlace que da Claude en la conversación y se devuelve tal cual,
 * con su formato. Este se reparte entre las fases (`project.avance`) y cada
 * capítulo reconocido se guarda como el texto de su fase, que pasa a «En curso».
 * Así el panel dice por dónde va de verdad y Claude sigue desde lo escrito.
 *
 * NO PISA LO QUE ESCRIBIÓ CLAUDE
 * ------------------------------
 * Si una fase ya tiene guardado un texto más largo que el del Word, se deja: lo
 * más probable es que sea el capítulo trabajado con Claude y el Word una versión
 * anterior. Se le dice cuál se conservó, para que no crea que se perdió.
 *
 * Tampoco cierra fases. «Terminada» la da Claude cuando el tesista aprueba el
 * capítulo, o él mismo desde «Por dónde vas»; un capítulo escrito no es un
 * capítulo revisado.
 *
 * REEMPLAZAR (28-oct)
 * -------------------
 * Con `reemplazar`, el archivo nuevo pasa a ser su avance: cada capítulo que
 * trae sustituye al guardado aunque sea más corto, y las fases con texto que no
 * vienen en él se vacían. Lo pidió un tesista que subió el archivo equivocado y
 * temía que «se cruzara la información»; antes solo podía «empezar de cero», que
 * borra todo y gasta una de sus tres veces. Se conservan sus datos (tema,
 * universidad), sus fuentes, sus análisis y las fases que dio por terminadas.
 */

const projectRepository = require('./project.repository');
const almacen = require('./project.storage');
const documento = require('./project.documento');
const { repartir, comoUnCapitulo } = require('./project.avance');
const figurasDelAvance = require('./project.figuras-avance');
const skillService = require('../skills/skill.service');
const { perfilDe } = require('../productos/producto.perfil');
const { enSerie } = require('../../shared/utils/enSerie');
const redaccion = require('./redaccion.service');
const logger = require('../../config/logger');

/** El mismo turno que `guardar_capitulo`: los dos escriben el texto de las fases. */
const claveDeProyecto = (userId, productCode) => `proyecto:${userId}:${productCode}`;

/** Ningún capítulo reconocido: se explica cómo titularlos en vez de guardar nada. */
class AvanceSinCapitulos extends Error {}

async function proyectoConLicencia(userId, productCode) {
  const conLicencia = await projectRepository.productosConLicencia(userId);
  if (!conLicencia.includes(productCode)) return null;
  const actual = await projectRepository.buscar(userId, productCode);
  return actual ?? projectRepository.asegurar(userId, productCode);
}

/**
 * Guarda las figuras del Word, para que salgan en su Word del método.
 *
 * Sin reemplazar se suman a las de antes, porque puede haber capítulos
 * conservados que las usan; con el mismo título, gana la nueva. Un fallo aquí no
 * estropea la subida: quedan las marcas, como antes.
 */
async function guardarFiguras(proyectoId, buffer, reemplazar) {
  try {
    const nuevas = figurasDelAvance.extraer(buffer);
    if (nuevas.length === 0 && !reemplazar) return;
    for (const { archivo, bytes } of nuevas) await almacen.guardarFigura(proyectoId, archivo, bytes);

    const lista = nuevas.map(({ titulo, archivo }) => ({ titulo, archivo }));
    const anteriores = reemplazar ? [] : ((await almacen.leerFigurasDeAvance(proyectoId)) ?? []);
    await almacen.guardarFigurasDeAvance(proyectoId, [
      ...lista,
      ...anteriores.filter((f) => !figurasDelAvance.archivoDe(lista, f.titulo)),
    ]);
  } catch (error) {
    logger.warn({ err: error, proyectoId }, 'No se pudieron guardar las figuras del avance');
  }
}

/**
 * Lee el Word, reparte sus capítulos y los guarda en sus fases.
 *
 * Devuelve null sin licencia vigente del método. Lanza `DocumentoNoValido` si
 * el archivo no es un Word con texto y `AvanceSinCapitulos` si no se reconoce
 * ningún capítulo.
 */
function subir(argumentos) {
  return enSerie(claveDeProyecto(argumentos.userId, argumentos.productCode), () => subirEnSuTurno(argumentos));
}

async function subirEnSuTurno({ userId, productCode, buffer, nombre, reemplazar = false }) {
  const parrafos = documento.leer(buffer);
  if (parrafos.length === 0) {
    throw new documento.DocumentoNoValido('Ese documento no tiene texto.');
  }

  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;

  // El resumen y la introducción de un informe no son del catálogo, pero se
  // guardan como un capítulo más con su clave, y el Word los pone delante.
  const apartes = perfilDe(productCode).seccionesAparte.map((s) => ({ code: s.clave, displayName: s.titulo }));
  const catalogo = [...apartes, ...(await skillService.listCatalog(productCode))];
  const { porFase, sinUbicar } = repartir(parrafos, {
    catalogo,
    esquema: proyecto.esquema?.capitulos ?? null,
    tipo: perfilDe(productCode).tipo,
  });

  if (porFase.size === 0) {
    throw new AvanceSinCapitulos(
      'No reconocimos ningún capítulo en tu documento. Ponle a cada uno su título en una línea ' +
        'aparte —«Capítulo II: Marco teórico», «Metodología», «Resultados»—, mejor con el estilo ' +
        '«Título 1» de Word, y vuelve a subirlo.',
    );
  }

  const nombres = new Map(catalogo.map((s) => [s.code, s.displayName]));
  const previas = new Map((proyecto.stages ?? []).map((e) => [e.skillCode, e]));
  const fases = [];
  const vaciadas = [];

  // En el orden del método, no en el del Word: así se leen en el panel.
  for (const skill of catalogo) {
    const texto = porFase.get(skill.code);
    const previa = previas.get(skill.code);

    if (!texto) {
      // Reemplazar: lo que el archivo nuevo no trae se vacía, para que no se
      // mezcle con el anterior. Las terminadas siguen terminadas.
      if (reemplazar && (previa?.palabras ?? 0) > 0) {
        await almacen.borrar(proyecto.id, skill.code);
        await projectRepository.guardarEtapa(proyecto.id, skill.code, {
          estado: previa.estado === 'LISTO' ? undefined : 'PENDIENTE',
          palabras: 0,
          textoAt: new Date(),
        });
        vaciadas.push({ code: skill.code, displayName: nombres.get(skill.code) });
      }
      continue;
    }

    const palabras = almacen.palabrasDe(texto);
    const fase = { code: skill.code, displayName: nombres.get(skill.code), palabras };

    if (!reemplazar && (previa?.palabras ?? 0) > palabras) {
      fases.push({ ...fase, conservada: true, palabrasGuardadas: previa.palabras });
      continue;
    }

    const guardado = await almacen.guardar(proyecto.id, skill.code, texto);
    await projectRepository.guardarEtapa(proyecto.id, skill.code, {
      estado: previa?.estado === 'LISTO' ? undefined : 'EN_CURSO',
      palabras: guardado.palabras,
      textoAt: new Date(),
    });
    fases.push({ ...fase, conservada: false });
  }

  const ficha = {
    nombre: nombre || 'avance.docx',
    subidoAt: new Date().toISOString(),
    palabras: parrafos.reduce((suma, p) => suma + p.texto.trim().split(/\s+/).length, 0),
    sinUbicar,
    fases,
    reemplazo: reemplazar,
    vaciadas,
  };
  await almacen.guardarFichaDeAvance(proyecto.id, ficha);
  await guardarFiguras(proyecto.id, buffer, reemplazar);
  // Lo que escribió por su cuenta es la mejor muestra de su voz mientras no
  // haya un reporte de IA que diga qué párrafos son suyos de verdad.
  await redaccion.recordarVozDelAvance(proyecto.id, [...porFase.values()]);
  return ficha;
}

/**
 * El Word subido por el enlace de la conversación, también como avance.
 *
 * Quien sube su avance desde el chat para que se lo completen veía el panel con
 * todas las fases «Sin empezar» y Claude, sin capítulos, no podía darle el Word
 * del método, que es el que sale con la plantilla y la portada llenada. Ahora
 * ese mismo Word pasa también a sus fases, como el del panel. Un Word sin
 * capítulos reconocibles o un fallo aquí no estropean la subida del documento:
 * devuelve null y se sigue.
 */
async function tambienComoAvance(argumentos) {
  try {
    return await subir(argumentos);
  } catch (error) {
    if (!(error instanceof AvanceSinCapitulos) && !(error instanceof documento.DocumentoNoValido)) {
      logger.warn({ err: error, userId: argumentos.userId, productCode: argumentos.productCode }, 'El documento subido no pasó a las fases');
    }
    return null;
  }
}

/** Las fases que admiten texto: las del catálogo y las secciones aparte del informe. */
async function fasesConTexto(productCode) {
  const apartes = perfilDe(productCode).seccionesAparte.map((s) => ({ code: s.clave, displayName: s.titulo }));
  return [...apartes, ...(await skillService.listCatalog(productCode))];
}

/**
 * Reemplaza UN capítulo con un Word entero (28-oct). Todo su texto va a esa
 * fase, aunque no traiga el título y aunque sea más corto: lo eligió él, en esa
 * fila. Devuelve `{ nombre, palabras }`, null sin licencia, o `{ error }`.
 */
function reemplazarCapitulo(argumentos) {
  return enSerie(claveDeProyecto(argumentos.userId, argumentos.productCode), () => reemplazarCapituloEnSuTurno(argumentos));
}

async function reemplazarCapituloEnSuTurno({ userId, productCode, capitulo, buffer }) {
  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;
  const fase = (await fasesConTexto(productCode)).find((s) => s.code === capitulo);
  if (!fase) return { error: 'no-es-fase' };

  const texto = comoUnCapitulo(documento.leer(buffer));
  if (!texto.trim()) throw new documento.DocumentoNoValido('Ese documento no tiene texto.');

  const previa = (proyecto.stages ?? []).find((e) => e.skillCode === capitulo);
  const guardado = await almacen.guardar(proyecto.id, capitulo, texto);
  await projectRepository.guardarEtapa(proyecto.id, capitulo, {
    estado: previa?.estado === 'LISTO' ? undefined : 'EN_CURSO',
    palabras: guardado.palabras,
    textoAt: new Date(),
  });
  return { nombre: fase.displayName, palabras: guardado.palabras };
}

/**
 * Vacía UN capítulo (28-oct): para los restos que entraron mal, como un título
 * suelto que dejó «4 palabras» en Resultados. Terminada sigue terminada; si no,
 * vuelve a sin empezar. Devuelve `{ nombre }`, null sin licencia, o `{ error }`.
 */
function quitarCapitulo(argumentos) {
  return enSerie(claveDeProyecto(argumentos.userId, argumentos.productCode), () => quitarCapituloEnSuTurno(argumentos));
}

async function quitarCapituloEnSuTurno({ userId, productCode, capitulo }) {
  const proyecto = await proyectoConLicencia(userId, productCode);
  if (!proyecto) return null;
  const fase = (await fasesConTexto(productCode)).find((s) => s.code === capitulo);
  if (!fase) return { error: 'no-es-fase' };

  const previa = (proyecto.stages ?? []).find((e) => e.skillCode === capitulo);
  await almacen.borrar(proyecto.id, capitulo);
  await projectRepository.guardarEtapa(proyecto.id, capitulo, {
    estado: previa?.estado === 'LISTO' ? undefined : 'PENDIENTE',
    palabras: 0,
    textoAt: new Date(),
  });
  return { nombre: fase.displayName };
}

/** La frase para quien lo subió por el enlace de la conversación, o '' si no pasó nada a las fases. */
function mensajeDeFasesDesdeElDocumento(ficha) {
  const guardadas = (ficha?.fases ?? []).filter((f) => !f.conservada);
  if (guardadas.length === 0) return '';
  return ` Además pasó a tus fases: ${guardadas.map((f) => `«${f.displayName}»`).join(', ')}.`;
}

/** Lo que dice el panel al terminar de subirlo. */
function mensajeDeSubida(ficha) {
  const guardadas = ficha.fases.filter((f) => !f.conservada);
  const conservadas = ficha.fases.filter((f) => f.conservada);
  const lista = (fases) => fases.map((f) => `«${f.displayName}»`).join(', ');

  return [
    guardadas.length > 0
      ? `Listo: ${guardadas.length === 1 ? 'pasó a su fase' : 'pasaron a sus fases'} ${lista(guardadas)}.`
      : 'Listo.',
    conservadas.length > 0
      ? `Se conservó lo que ya tenías con Claude en ${lista(conservadas)}, que era más largo que tu Word.`
      : '',
    (ficha.vaciadas ?? []).length > 0
      ? `Como reemplazaste tu avance, quedaron vacías ${lista(ficha.vaciadas)}, que no venían en este archivo.`
      : '',
    'Abre Claude y dile «sigamos»: seguirá desde lo que ya escribiste.',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * La ficha para el panel, o null si no subió ningún avance. Un fallo al leerla
 * tampoco es motivo para que el panel entero no cargue: se queda sin el aviso.
 */
async function fichaDelPanel(proyecto) {
  if (!proyecto?.id) return null;
  try {
    return await almacen.leerFichaDeAvance(proyecto.id);
  } catch {
    return null;
  }
}

/** Quita la ficha. Lo que ya pasó a las fases se queda: es su texto, y se sigue trabajando ahí. */
async function quitar(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  return proyecto ? almacen.borrarFichaDeAvance(proyecto.id) : false;
}

module.exports = {
  subir,
  quitar,
  reemplazarCapitulo,
  quitarCapitulo,
  fichaDelPanel,
  mensajeDeSubida,
  tambienComoAvance,
  mensajeDeFasesDesdeElDocumento,
  AvanceSinCapitulos,
};
