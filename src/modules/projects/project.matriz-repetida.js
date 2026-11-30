'use strict';

/**
 * La matriz de consistencia, una sola vez.
 *
 * Claude la guardó dentro del Capítulo I («## Matriz de consistencia») y otra
 * vez como anexo, y el Word la imprimía dos veces (30-nov-2026). Va en el anexo,
 * que es donde la ponen el método y los reglamentos.
 *
 * Solo se quita la del capítulo si es CASI LA MISMA que la del anexo. Si es
 * distinta no se sabe cuál vale, y si el capítulo habla de sus tablas en otro
 * apartado («como muestra la Tabla 2»), quitarla dejaría esa frase sin tabla: en
 * los dos casos se quedan las dos.
 */

const MATRIZ_RE = /matriz de consistencia/i;
/** El apartado que es solo la matriz. «Operacionalización y matriz de consistencia» lleva algo más. */
const SOLO_MATRIZ_RE = /^[\s*_]*(?:\d+(?:\.\d+)*\.?\s+)?(?:la\s+)?matriz de consistencia[\s*_.:]*$/i;
/** Más texto que una presentación y una nota es contenido, y no se quita. */
const MAXIMO_DE_TEXTO = 80;
const PARECIDO_MINIMO = 0.85;

const palabrasDe = (texto) =>
  new Set(
    String(texto ?? '')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
  );

/** De 0 a 1: cuántas palabras comparten, del total de las dos. */
function parecido(a, b) {
  const unas = palabrasDe(a);
  const otras = palabrasDe(b);
  if (unas.size === 0 || otras.size === 0) return 0;
  const comunes = [...unas].filter((p) => otras.has(p)).length;
  return comunes / (unas.size + otras.size - comunes);
}

/** Las filas de las tablas en Markdown: lo que de verdad es la matriz. */
const filasDe = (texto) =>
  String(texto ?? '')
    .split('\n')
    .filter((l) => /^\s*\|/.test(l))
    .join('\n');

/** El apartado de la matriz dentro de un capítulo, y el capítulo sin él. Null si no lo hay. */
function separar(texto) {
  const resto = [];
  const apartado = [];
  let nivel = null;
  let enCodigo = false;

  for (const linea of String(texto ?? '').split('\n')) {
    if (/^\s*```/.test(linea)) enCodigo = !enCodigo;
    const encabezado = enCodigo ? null : linea.match(/^(#{1,4})\s+(.*)$/);
    if (encabezado) {
      if (nivel !== null && encabezado[1].length <= nivel) nivel = null;
      if (nivel === null && apartado.length === 0 && SOLO_MATRIZ_RE.test(encabezado[2])) {
        nivel = encabezado[1].length;
      }
    }
    (nivel === null ? resto : apartado).push(linea);
  }
  return apartado.length > 0 ? { resto: resto.join('\n').trim(), apartado: apartado.join('\n') } : null;
}

/** Los números de las tablas rotuladas dentro de un texto. */
const tablasDe = (texto) =>
  [...String(texto).matchAll(/^\s*[*_]*\s*Tabla\s+(\d+(?:\.\d+)*)\s*[*_]*\s*$/gim)].map((m) => m[1]);

/** Los números que menciona un texto: «Tabla 2», «Tablas 2 y 3», «Tablas 2 a 4». */
function tablasMencionadas(texto) {
  const numeros = new Set();
  for (const m of String(texto).matchAll(/\btablas?\s+(\d+(?:\.\d+)*(?:\s*(?:,|y|e|a|al|–|-)\s*\d+(?:\.\d+)*)*)/gi)) {
    const suyos = m[1].match(/\d+(?:\.\d+)*/g);
    suyos.forEach((n) => numeros.add(n));
    if (/\b(?:a|al)\b|[–-]/.test(m[1]) && suyos.every((n) => /^\d+$/.test(n))) {
      for (let n = Number(suyos[0]); n <= Number(suyos.at(-1)) && numeros.size < 500; n += 1) numeros.add(String(n));
    }
  }
  return numeros;
}

/** Los capítulos del cuerpo, sin la matriz que ya está en un anexo. */
function sinMatrizRepetida(cuerpo, anexos) {
  const matrices = anexos
    .filter((a) => MATRIZ_RE.test(a.titulo) || MATRIZ_RE.test(a.texto))
    .map((a) => filasDe(MATRIZ_RE.test(a.titulo) ? a.texto : separar(a.texto)?.apartado ?? a.texto))
    .filter(Boolean);
  if (matrices.length === 0) return cuerpo;

  return cuerpo.map((capitulo) => {
    const partes = separar(capitulo.texto);
    if (!partes || !partes.resto) return capitulo;
    const filas = filasDe(partes.apartado);
    if (!filas || !matrices.some((m) => parecido(filas, m) >= PARECIDO_MINIMO)) return capitulo;

    const enTexto = partes.apartado.split('\n').filter((l) => !/^\s*(?:\||#)/.test(l)).join(' ');
    if ((enTexto.match(/[\p{L}\p{N}]+/gu) ?? []).length > MAXIMO_DE_TEXTO) return capitulo;

    const mencionadas = tablasMencionadas(partes.resto);
    if (tablasDe(partes.apartado).some((n) => mencionadas.has(n))) return capitulo;
    return { ...capitulo, texto: partes.resto };
  });
}

module.exports = { sinMatrizRepetida };
