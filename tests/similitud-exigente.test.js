'use strict';

/**
 * El control que no deja guardar un párrafo marcado por el reporte de
 * similitud si quedó casi igual (ver `project.similitud-exigente`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const exigente = require('../src/modules/projects/project.similitud-exigente');

const ORIGINAL =
  'Perez Chavez (2024), en su tesis cuyo título es Titularidad de magistrados como mecanismo de fortalecimiento ' +
  'de políticas públicas, señaló en su objetivo general que pretendía determinar en qué medida la presencia de ' +
  'magistrados titulares fortalece la política de reforma del sistema de justicia peruano, y concluyó que el alto ' +
  'número de jueces provisionales viene de tiempo atrás y empeora porque el Estado no convoca concursos.';

// Así lo dejó Claude el 7-dic: otro arranque y casi todo lo demás igual.
const RETOCADO =
  'La tesis de Perez Chavez (2024), titulada Titularidad de magistrados como mecanismo de fortalecimiento de ' +
  'políticas públicas, señaló en su objetivo general que pretendía determinar en qué medida la presencia de ' +
  'magistrados titulares fortalece la política de reforma del sistema de justicia peruano, y concluyó que el alto ' +
  'número de jueces provisionales viene de tiempo atrás y empeora porque el Estado no convoca concursos.';

const REHECHO =
  'Para Perez Chavez (2024), cuya tesis se tituló Titularidad de magistrados como mecanismo de fortalecimiento de ' +
  'políticas públicas, había que medir cuánto ayudan los jueces con plaza fija a reformar la justicia del país. ' +
  'Su hallazgo central apunta a un problema antiguo: las plazas provisionales se acumulan desde hace años y crecen ' +
  'cada vez que el Estado deja pasar otra convocatoria sin abrir concursos.';

const TITULO = 'Titularidad de magistrados como mecanismo de fortalecimiento de políticas públicas';

test('un párrafo apenas retocado se rechaza y dice qué tramos siguen iguales', () => {
  const motivo = exigente.motivo(ORIGINAL, RETOCADO);
  assert.match(motivo, /TURNITIN LO MARCÓ/);
  assert.match(motivo, /6 o más palabras/);
  assert.match(motivo, /grupos de 4 palabras/);
  assert.match(motivo, /«titularidad de magistrados como mecanismo de fortalecimiento de políticas públicas señaló en…»/);
});

test('rehecho de verdad pasa, con el título de la tesis declarado intocable', () => {
  assert.equal(exigente.motivo(ORIGINAL, REHECHO, { intocables: [TITULO] }), null);
});

test('sin declarar el título, el título solo ya es un tramo igual', () => {
  const { tramos } = exigente.medir(ORIGINAL, REHECHO);
  assert.ok(tramos.some((t) => t.startsWith('titularidad de magistrados')));
});

test('nombres propios, normas, fechas, cifras, comillas y citas no cuentan', () => {
  const original =
    'Según la Corte Interamericana de Derechos Humanos, la Ley N.º 29182 del 10 de enero de 2019 dispuso que ' +
    '«los jueces militares serán oficiales en actividad» (Gonzales, 2025), con 1257 cargos.';
  const nuevo =
    'La Ley N.º 29182 del 10 de enero de 2019 fijó, para la Corte Interamericana de Derechos Humanos, que ' +
    '«los jueces militares serán oficiales en actividad» (Gonzales, 2025); fueron 1257 cargos.';
  assert.deepEqual(exigente.medir(original, nuevo).tramos, []);
});

test('lo que Turnitin halló no puede volver pegado a un nombre, pero el nombre solo sí', () => {
  const original =
    'En el caso Cuya Lavy y otros vs. Perú la Corte Interamericana de Derechos Humanos exigió una evaluación objetiva.';
  const halladas = ['en el caso cuya lavy y otros vs perú la corte interamericana de derechos humanos exigió una evaluación'];
  const pegado =
    'Para los jueces ratificados, en el caso Cuya Lavy y otros vs. Perú la Corte Interamericana de Derechos Humanos ' +
    'exigió una evaluación con criterios conocidos de antemano.';
  const motivo = exigente.motivo(original, pegado, { halladas });
  assert.match(motivo, /repite lo que Turnitin halló/);
  assert.match(motivo, /Corte IDH/);

  const suelto =
    'La Corte Interamericana de Derechos Humanos pidió criterios conocidos de antemano para ratificar jueces, ' +
    'según resolvió al decidir Cuya Lavy y otros vs. Perú.';
  assert.deepEqual(exigente.medir(original, suelto, { halladas }).halladas, []);
});

test('lo hallado de pocas palabras de contenido no se cuenta', () => {
  const halladas = ['de la judicatura y del poder'];
  const nuevo = 'La independencia de la judicatura y del poder político importa.';
  assert.deepEqual(exigente.medir('Otro texto.', nuevo, { halladas }).halladas, []);
});

test('el tope de grupos de 4 palabras es el 20 %', () => {
  assert.equal(exigente.RETENCION_MAXIMA, 20);
  assert.equal(exigente.TRAMO_MAXIMO, 6);
  const { retencion } = exigente.medir(ORIGINAL, RETOCADO);
  assert.ok(retencion > 80, `retención ${retencion}`);
});
