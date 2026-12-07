'use strict';

/**
 * ¿Un párrafo que marcó Turnitin quedó lo bastante lejos de su texto de antes?
 *
 * 7-dic-2026: una pasada entera sobre la monografía de Hervet bajó la
 * similitud del 23 % al 21 %. Las 18 reescrituras guardaban entre el 20 % y el
 * 45 % de los grupos de 4 palabras del original y, en muchas, tramos de 8 o más
 * palabras seguidas: lo que Turnitin vuelve a encontrar. El servidor no lo medía.
 *
 * Se cuenta solo lo que se puede cambiar: lo que va entre comillas, las citas
 * entre paréntesis con su año, las marcas [AR…] y lo que Claude declara
 * intocable (el título de una tesis, el nombre de una ley o de una institución)
 * cortan los tramos y no suman. Solo se aplica a párrafos que el reporte de
 * similitud marcó: humanizar sin reporte no pasa por aquí.
 */

/** Palabras seguidas iguales al original a partir de las cuales se rechaza. */
const TRAMO_MAXIMO = 6;
/** Parte de los grupos de 4 palabras del original que puede quedar, en %. */
const RETENCION_MAXIMA = 20;

const CORTE = '\u0000';

const MAYUSCULA = '[A-ZÁÉÍÓÚÑÜ][\\p{L}.]*';
const UNION = '(?:\\s+(?:de|del|la|las|los|el|y|e|en|para|por|vs\\.?|contra))*';
const NOMBRE_PROPIO = new RegExp(`${MAYUSCULA}(?:${UNION}\\s+${MAYUSCULA})+`, 'gu');
const FECHA =
  /(?:\b\d{1,2}\s+de\s+)?\b(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|se(?:p|t)tiembre|octubre|noviembre|diciembre)(?:\s+(?:de|del)\s+\d{4})?/giu;
const NORMA =
  /\b(?:ley|decreto(?:\s+(?:legislativo|supremo|de\s+urgencia))?|resoluci[oó]n|directiva|art[ií]culo|numeral|inciso|expediente|exp\.)\s+(?:n\.?\s*[º°o]\.?\s*)?[\d][\d.\-/A-Z]*/giu;

const normalizar = (palabra) =>
  String(palabra)
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]/gu, '');

const escapar = (texto) => texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** El texto con lo protegido cambiado por un corte, que ningún tramo atraviesa. */
function sinLoProtegido(texto, intocables) {
  let t = String(texto ?? '');
  t = t.replace(/\[AR[0-9A-F]{8}(?::[^\]\n]{1,40})?\]|\[FALTA FUENTE\]/gi, CORTE);
  t = t.replace(/«[^»]*»|“[^”]*”|"[^"]*"/g, CORTE);
  t = t.replace(/\([^()]*\b(1[89]|20)\d{2}[a-z]?\b[^()]*\)/g, CORTE);
  // Nombres propios de dos o más palabras con mayúscula (Corte Interamericana de Derechos Humanos,
  // caso Cuya Lavy y otros vs. Perú) y normas con su número (Ley N.º 29182, artículo 139).
  t = t.replace(NOMBRE_PROPIO, CORTE);
  t = t.replace(NORMA, CORTE);
  // Las cifras y las fechas no pueden cambiar (`comprobarReescritura`): no cuentan.
  t = t.replace(FECHA, CORTE);
  t = t.replace(/\d[\d.,:%º°]*/g, CORTE);
  const lista = (intocables ?? [])
    .map((x) => String(x).trim())
    .filter((x) => x.split(/\s+/).length >= 2)
    .sort((a, b) => b.length - a.length);
  for (const frase of lista) {
    t = t.replace(new RegExp(escapar(frase).replace(/\s+/g, '\\s+'), 'gi'), CORTE);
  }
  return t;
}

/** Los trozos de palabras normalizadas que quedan entre cortes. */
function trozos(texto, intocables) {
  return sinLoProtegido(texto, intocables)
    .split(CORTE)
    .map((t) => t.split(/\s+/).map(normalizar).filter(Boolean))
    .filter((t) => t.length > 0);
}

function grupos(lista, n) {
  const salida = [];
  for (const trozo of lista) {
    for (let i = 0; i + n <= trozo.length; i += 1) salida.push(trozo.slice(i, i + n).join(' '));
  }
  return salida;
}

/** Los tramos más largos del nuevo que están tal cual en el original (de `TRAMO_MAXIMO` palabras o más). */
function tramosIguales(original, nuevo) {
  const delOriginal = new Set(grupos(original, TRAMO_MAXIMO));
  const tramos = [];
  for (const trozo of nuevo) {
    let i = 0;
    while (i + TRAMO_MAXIMO <= trozo.length) {
      if (!delOriginal.has(trozo.slice(i, i + TRAMO_MAXIMO).join(' '))) {
        i += 1;
        continue;
      }
      let fin = i + TRAMO_MAXIMO;
      while (fin < trozo.length && delOriginal.has(trozo.slice(fin - TRAMO_MAXIMO + 1, fin + 1).join(' '))) fin += 1;
      tramos.push(trozo.slice(i, fin).join(' '));
      i = fin;
    }
  }
  return tramos;
}

/**
 * `{ tramos, retencion }`: los tramos de 6 o más palabras que siguen iguales y
 * el % de grupos de 4 palabras del original que sigue en el nuevo.
 */
function medir(original, nuevo, { intocables = [] } = {}) {
  const antes = trozos(original, intocables);
  const despues = trozos(nuevo, intocables);
  const cuatroAntes = grupos(antes, 4);
  const cuatroDespues = new Set(grupos(despues, 4));
  const retencion =
    cuatroAntes.length === 0
      ? 0
      : Math.round((100 * cuatroAntes.filter((g) => cuatroDespues.has(g)).length) / cuatroAntes.length);
  return { tramos: tramosIguales(antes, despues), retencion };
}

/** «uno dos … doce…»: un tramo largo se enseña por su principio. */
function corto(tramo) {
  const palabras = tramo.split(' ');
  return `«${palabras.slice(0, 12).join(' ')}${palabras.length > 12 ? '…' : ''}»`;
}

/** El motivo para rechazarlo, o null si quedó lo bastante lejos. */
function motivo(original, nuevo, opciones) {
  const { tramos, retencion } = medir(original, nuevo, opciones);
  if (tramos.length === 0 && retencion <= RETENCION_MAXIMA) return null;
  const partes = [];
  if (tramos.length > 0) {
    partes.push(
      `deja ${tramos.length === 1 ? 'un tramo' : `${tramos.length} tramos`} de ${TRAMO_MAXIMO} o más palabras ` +
        `igual que el original, que Turnitin vuelve a encontrar: ${tramos.slice(0, 4).map(corto).join(', ')}`,
    );
  }
  if (retencion > RETENCION_MAXIMA) {
    partes.push(`conserva el ${retencion} % de los grupos de 4 palabras del original (el tope es ${RETENCION_MAXIMA} %)`);
  }
  return (
    `TURNITIN LO MARCÓ y ${partes.join('; y ')}. Rehazlo desde cero con otra estructura (otro sujeto, otro ` +
    'orden, la idea partida de otra manera). Si un tramo es el título de una tesis, el nombre de una ley o de una ' +
    'institución, o una cita textual, pásalo en "intocables" de ese párrafo'
  );
}

module.exports = { TRAMO_MAXIMO, RETENCION_MAXIMA, medir, motivo };
