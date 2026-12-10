'use strict';

/**
 * Los moldes que siguieron marcados tras una buena reescritura en la prueba
 * de la 4.5 (claude.ai, 9-dic-2026): el servidor los avisa al guardar, porque
 * el Claude del tesista no siempre carga la skill.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const c = require('../src/modules/projects/project.humanizado-controles');

test('avisa del relleno de cierre aunque viniera del original', () => {
  const a = c.avisosDeMolde(7, 'La ferretería busca una gestión sostenible e integral de sus existencias.');
  assert.equal(a.length, 1);
  assert.match(a[0], /¶7: «sostenible e integral»/);
});

test('avisa de la explicación de manual del coeficiente, y no de un rango que no lo es', () => {
  const con = 'Se usó Rho de Spearman; este coeficiente va de -1 a +1, y los valores cercanos a 1 indican más fuerza.';
  assert.match(c.avisosDeMolde(19, con).join('\n'), /de -1 a \+1/);
  assert.match(c.avisosDeMolde(19, 'El índice oscila entre −1 y 1.').join('\n'), /coeficiente/);
  assert.deepEqual(c.avisosDeMolde(19, 'Se encuestó de 1 a 15 trabajadores por turno, de -1 a 10 grados.'), []);
});

test('avisa del cierre «confirma la hipótesis» solo si el dato ya está dicho antes', () => {
  const repetido = 'El Rho fue 0,736 con p = 0,000. Su relación es alta y confirma la hipótesis planteada.';
  assert.match(c.avisosDeMolde(27, repetido).join('\n'), /confirma la hipótesis/);
  assert.deepEqual(c.avisosDeMolde(27, 'La prueba confirma la hipótesis planteada.'), []);
});

test('avisa de la recomendación que vuelve a contar el resultado', () => {
  const a = c.avisosDeMolde(
    34,
    'Primera: A los directivos se les recomienda poner en marcha un sistema de inventarios, ya que esta variable mostró una relación significativa.',
  );
  assert.match(a.join('\n'), /la recomendación vuelve a contar el resultado/);
  const b = c.avisosDeMolde(35, 'Segunda: Dado que la gestión se encuentra en un nivel regular, se recomienda capacitar al personal.');
  assert.match(b.join('\n'), /la recomendación/);
  assert.deepEqual(
    c.avisosDeMolde(36, 'Tercera: Se recomienda que el jefe de almacén haga un conteo cíclico cada lunes con el kárdex.'),
    [],
  );
});

test('en el conjunto: dos conclusiones con el mismo cierre y el dato repetido en el párrafo de al lado', () => {
  const a = c.avisosDeConjunto([
    [26, 'La relación fue alta (Rho = 0,736), mayor que la de Pérez (0,512).'],
    [27, 'Su Rho fue 0,736 con p = 0,000.'],
    [30, 'Primera: la gestión se relaciona con la rentabilidad, y ese resultado indica que conviene ordenar el almacén.'],
    [31, 'Segunda: la rotación pesa sobre el margen, y este dato muestra que hay mercadería parada.'],
    [40, 'Otra vez 0,736 lejos, que no cuenta.'],
  ]);
  assert.match(a.join('\n'), /¶30, ¶31 cierran con el mismo molde/);
  assert.match(a.join('\n'), /¶26 y ¶27 repiten «0,736»/);
  assert.doesNotMatch(a.join('\n'), /0,000/);
  assert.doesNotMatch(a.join('\n'), /¶40/);
});

test('un párrafo limpio no lleva avisos de molde', () => {
  assert.deepEqual(
    c.avisosDeMolde(5, 'Se encuestó a 32 trabajadores del almacén y el 41 % dijo que el kárdex se actualiza una vez por semana.'),
    [],
  );
  assert.deepEqual(c.avisosDeConjunto([[1, 'Uno.'], [2, 'Dos.']]), []);
});
