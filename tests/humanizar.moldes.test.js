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

// ── ChatGPT: lo que se rechaza en vez de avisar (9-dic-2026) ─────────────────

const { comprobarReescritura } = require('../src/modules/projects/project.reescritura');

const RESULTADO =
  'En la Tabla 3 se muestra que la gestión de inventarios y la rentabilidad mantienen una relación positiva y ' +
  'significativa, con un coeficiente Rho de Spearman de 0,736 y un p valor de 0,000, menor a 0,05. Con este ' +
  'resultado se rechaza la hipótesis nula y se acepta la hipótesis alterna de la investigación.';

test('ChatGPT: rechaza los moldes, el punto y coma de más y el cierre «…, resultado que…»', () => {
  assert.match(
    c.rechazoDeMolde('Las empresas buscan crecer.', 'Las empresas buscan un crecimiento sostenible e integral.'),
    /relleno de cierre/,
  );
  const conPuntoYComa =
    'La relación fue positiva y significativa; el Rho de Spearman fue de 0,736 y el p valor de 0,000; con ese ' +
    'resultado se rechaza la hipótesis nula y se acepta la alterna de la investigación, menor a 0,05 en la Tabla 3.';
  assert.match(c.rechazoDeMolde(RESULTADO, conPuntoYComa), /punto y coma/);
  const conCierre =
    'En la Tabla 3 la gestión de inventarios y la rentabilidad se relacionan de forma positiva y significativa ' +
    '(Rho de Spearman 0,736, p valor 0,000, menor a 0,05), resultado que lleva a rechazar la hipótesis nula y ' +
    'a aceptar la hipótesis alterna de la investigación.';
  assert.match(c.rechazoDeMolde(RESULTADO, conCierre), /resultado que/);
});

test('ChatGPT: rechaza el párrafo recortado y la recomendación que empieza como la original', () => {
  assert.match(
    c.rechazoDeMolde(RESULTADO, 'La Tabla 3 da Rho 0,736 y p 0,000, menor a 0,05; se acepta la hipótesis alterna.'),
    /más corto que el original/,
  );
  const original = 'Primera: Se recomienda a los directivos de la ferretería implementar un sistema de inventarios.';
  assert.match(
    c.rechazoDeMolde(original, 'Primera: Se recomienda a los directivos de la empresa poner en marcha un sistema de control.'),
    /empieza igual que el original/,
  );
  assert.equal(
    c.rechazoDeMolde(original, 'Primera: Los directivos de la ferretería pueden implantar un kárdex digital este año.'),
    null,
  );
});

test('ChatGPT: un buen párrafo pasa', () => {
  const bueno =
    'La Tabla 3 muestra que, en la ferretería, gestionar mejor los inventarios va de la mano de una rentabilidad ' +
    'más alta: el Rho de Spearman fue de 0,736 con un p valor de 0,000, por debajo de 0,05, de modo que se rechaza ' +
    'la hipótesis nula y se acepta la hipótesis alterna planteada en la investigación.';
  assert.equal(c.rechazoDeMolde(RESULTADO, bueno), null);
});

test('la frase de manual «de -1 a +1» se puede quitar sin que falten cifras', () => {
  const original =
    'Se aplicó el Rho de Spearman con un nivel de significancia de 0,05; este coeficiente va de -1 a +1, y sus ' +
    'valores cercanos a 1 señalan una correlación positiva fuerte.';
  assert.equal(comprobarReescritura(original, 'Para contrastar las hipótesis se usó el Rho de Spearman, con una significancia de 0,05.'), null);
  // Otras cifras siguen protegidas.
  assert.match(comprobarReescritura(original, 'Se usó el Rho de Spearman, con significancia de 0,01.'), /falta la cifra «0,05»/);
  // Y dejarla también vale.
  assert.equal(comprobarReescritura(original, `${original} `), null);
});

test('la oración aparte que solo comenta la anterior («Esta medida responde…»)', () => {
  const g2 =
    'Primera: Los directivos de la ferretería pueden organizar un sistema de gestión de inventarios. Esta medida ' +
    'responde a la relación positiva y significativa identificada entre las variables.';
  assert.match(c.avisosDeMolde(34, g2).join('\n'), /«Esta medida responde…» solo comenta lo anterior/);
  assert.match(c.rechazoDeMolde('Primera: Se recomienda implementar un sistema.', g2), /solo comenta lo anterior/);
  assert.match(c.avisosDeMolde(18, 'El alfa fue 0,891 y 0,874. Ambos valores reflejan una alta consistencia.').join('\n'), /Ambos valores reflejan/);
  // Abriendo el párrafo, o sin verbo de comentario, no cuenta.
  assert.deepEqual(c.avisosDeMolde(26, 'Este hallazgo se acerca al de Rodríguez (2022). Esta muestra no representa a la región.'), []);
});

test('el comentario detrás de punto y coma también cuenta («…; esta distribución muestra…»)', () => {
  const g3 =
    'En la Tabla 1, el 46,7 % califica como regular la gestión de inventarios y el 20,0 % la evalúa como buena; ' +
    'esta distribución muestra que el control de las existencias aún presenta dificultades.';
  assert.match(c.avisosDeMolde(18, g3).join('\n'), /«esta distribución muestra…» solo comenta/);
  // El punto y coma que separa dos datos no es comentario.
  assert.deepEqual(c.avisosDeMolde(18, 'El 46,7 % la califica como regular; el 33,3 %, como deficiente.'), []);
});

test('dos arranques de manual de metodología en un párrafo (G3, 10-dic-2026)', () => {
  const g3 =
    'Para recopilar los datos se utilizó la encuesta y se aplicó un cuestionario de 24 ítems. La validez fue ' +
    'revisada por tres expertos. Respecto a la confiabilidad, se obtuvo un Alfa de Cronbach de 0,891.';
  assert.match(c.avisosDeMolde(15, g3).join('\n'), /«Para recopilar los…», «Respecto a la…» son arranques de manual/);
  assert.match(c.rechazoDeMolde(g3, g3), /arranques de manual/);
  const otro =
    'Una vez recogidas, las respuestas se codificaron en SPSS 27. Para la contrastación de las hipótesis se ' +
    'evaluó primero la normalidad con Shapiro-Wilk.';
  assert.match(c.avisosDeMolde(16, otro).join('\n'), /arranques de manual/);
  // Uno solo no basta, y «para» sin la fórmula tampoco cuenta.
  const g2 =
    'La encuesta fue la técnica elegida. Tres expertos revisaron las preguntas. En cuanto a la confiabilidad, ' +
    'el Alfa de Cronbach alcanzó 0,891. Para los directivos esto sirve de poco.';
  assert.deepEqual(c.avisosDeMolde(15, g2), []);
});

test('el comentario con un inciso delante («…; en conjunto, estas valoraciones muestran…», G4)', () => {
  const g4 =
    'En la Tabla 1 se aprecia que el 46,7 % considera regular la gestión y el 20,0 % la califica como buena; ' +
    'en conjunto, estas valoraciones muestran que el control de las existencias todavía presenta dificultades.';
  assert.match(c.avisosDeMolde(18, g4).join('\n'), /«en conjunto, estas…» solo comenta/);
  assert.match(c.avisosDeMolde(18, 'El alfa fue 0,891. Por tanto, ambos valores indican alta consistencia.').join('\n'), /solo comenta/);
  // Abriendo el párrafo sigue sin contar.
  assert.deepEqual(c.avisosDeMolde(18, 'En conjunto, estos datos muestran una gestión regular de las existencias.'), []);
});

test('«…, junto con…» cerrando una enumeración y las rayas son molde (Huella, cliente 10-dic-2026)', () => {
  const junto =
    'Las habilidades socioemocionales abarcan la regulación emocional y la colaboración interpersonal, ' +
    'junto con la resiliencia adaptativa frente a entornos de alta exigencia.';
  assert.match(c.avisosDeMolde(3, junto).join('\n'), /«…, junto con…» para cerrar una enumeración es molde/);
  assert.match(c.rechazoDeMolde(junto, junto), /junto con/);
  // Sin coma delante es uso normal.
  assert.deepEqual(c.avisosDeMolde(46, 'Se aplicó la escala EIS junto con métricas de desempeño del área.'), []);

  const raya = 'Las normas compartidas —en los planos individual y grupal— se relacionan con el compromiso.';
  assert.match(c.avisosDeMolde(21, raya).join('\n'), /lleva 2 rayas \(—\)/);
  // También si el original ya las traía: antes solo se avisaba cuando el texto nuevo metía más.
  assert.match(c.avisosDelParrafo(21, raya, raya.replace('compromiso', 'compromiso laboral')).join('\n'), /rayas \(—\)/);
  assert.match(c.rechazoDeMolde(raya, raya), /raya/);
  // El guion corto de los rangos no cuenta.
  assert.deepEqual(c.avisosDeMolde(5, 'El periodo 2020–2024 abarcó cinco cohortes.'), []);
});

test('metodología de manual: la que Turnitin contaba en el «*%» de ChatGPT (G5) y la contada desde el caso (G6, 0 %)', () => {
  const g5 =
    'La investigación fue aplicada porque se orientó a atender una dificultad concreta de la ferretería. Se adoptó ' +
    'un enfoque cuantitativo, pues la información recogida fue numérica. El diseño fue no experimental, transversal ' +
    'y de nivel correlacional, ya que las variables no se modificaron.';
  assert.match(c.avisosDeMolde(16, g5).join('\n'), /metodología de manual/);
  assert.match(c.rechazoDeMolde(g5, g5), /metodología de manual/);
  const etica =
    'La investigación tomó como referencia los principios éticos de Beauchamp y Childress. Durante el estudio se ' +
    'protegió la identidad de los participantes, quienes brindaron su consentimiento informado.';
  assert.match(c.avisosDeMolde(20, etica).join('\n'), /metodología de manual/);
  const g6 =
    'El trabajo se realizó en la ferretería El Constructor, en La Esperanza, sin cambiar las condiciones en que se ' +
    'desarrollaban las actividades del negocio, pues la información se obtuvo en un solo periodo (investigación ' +
    'aplicada, enfoque cuantitativo, diseño no experimental, transversal y correlacional).';
  assert.deepEqual(c.avisosDeMolde(16, g6), []);
  // Una sola definición no basta.
  assert.deepEqual(c.avisosDeMolde(16, 'El enfoque fue cuantitativo y se encuestó a los 30 trabajadores de la tienda.'), []);
});

test('ética de manual tras bajar similitud: «se guió por… principios propuestos por» (C3, 10-dic-2026, hoja testigo)', () => {
  const c3 =
    'En cuanto a los aspectos éticos, el estudio se guió por la autonomía, la beneficencia, la no maleficencia y la ' +
    'justicia, principios propuestos por Beauchamp y Childress. Ningún trabajador de la ferretería contestó el ' +
    'cuestionario sin antes dar su consentimiento informado.';
  assert.match(c.avisosDeMolde(72, c3).join('\n'), /metodología de manual/);
  // C2 (0 % en Turnitin): un solo rasgo no basta.
  const c2 =
    'En cuanto a los aspectos éticos, el estudio siguió los principios de autonomía, beneficencia, no maleficencia ' +
    'y justicia, y cada trabajador dio su consentimiento antes de responder.';
  assert.deepEqual(c.avisosDeMolde(20, c2).filter((a) => /metodología/.test(a)), []);
});
