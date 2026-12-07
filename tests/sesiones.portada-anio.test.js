'use strict';

/**
 * El año de la portada de las sesiones de aprendizaje.
 *
 * Salía el de hoy: el curso de prueba del 7-dic-2026, del ciclo de verano
 * 2027-0, llevaba «2026» en la portada. Un docente planifica en diciembre el
 * ciclo de enero, así que el año es el del periodo del sílabo, no el del día.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');

const documento = require('../src/modules/projects/project.docx');
const { anioDelPeriodo } = require('../src/modules/projects/project.service');

const ficha = (datos) => [{ skillCode: 'sesiones-fase0-silabo', datos }];

/** El texto de la portada: lo que va antes del primer capítulo. */
async function textoDelWord(opciones) {
  const buffer = await documento.armar({
    tema: 'Estadística Aplicada a la Gestión',
    nombre: 'Mg. Rosa Elvira Quispe Salazar',
    rotuloAutor: 'Docente: ',
    hoy: new Date(2026, 11, 7),
    capitulos: [{ titulo: 'Sesión 1', texto: 'Texto.' }],
    ...opciones,
  });
  const xml = new AdmZip(buffer).readAsText('word/document.xml');
  return [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]);
}

test('el año sale del periodo de la ficha', () => {
  assert.equal(anioDelPeriodo(ficha({ periodo: 'ciclo de verano 2027-0' })), 2027);
  assert.equal(anioDelPeriodo(ficha({ periodo: '2027-I', ciclo: 'IV' })), 2027);
});

test('sin periodo, del ciclo si trae el año', () => {
  assert.equal(anioDelPeriodo(ficha({ ciclo: '2026-II' })), 2026);
});

test('sin un año escrito, nulo: la portada pone el de hoy, como antes', () => {
  assert.equal(anioDelPeriodo(ficha({ ciclo: 'IV', creditos: '3' })), null);
  assert.equal(anioDelPeriodo([]), null);
  assert.equal(anioDelPeriodo(undefined), null);
});

test('la portada pone el año del periodo y no el de hoy', async () => {
  const textos = await textoDelWord({ anioPortada: 2027 });

  assert.ok(textos.includes('2027'), textos.join(' | '));
  assert.ok(!textos.includes('2026'), textos.join(' | '));
});

test('sin año del periodo, el de hoy', async () => {
  const textos = await textoDelWord({});

  assert.ok(textos.includes('2026'), textos.join(' | '));
});
