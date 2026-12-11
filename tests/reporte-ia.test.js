'use strict';

/**
 * El reporte de IA de Turnitin: cómo se reconocen sus resaltados en el PDF y
 * cómo se cruzan sus palabras con los párrafos del Word.
 *
 * El PDF de verdad no se guarda en el repositorio (es la tesis de un cliente):
 * aquí se prueba con la lista de operaciones que devuelve pdfjs, que es lo que
 * lee `resaltados`, y con reportes ya leídos.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const r = require('../src/modules/projects/project.reporte-ia');
const controles = require('../src/modules/projects/project.humanizado-controles');

const OPS = { save: 10, restore: 11, transform: 12, setFillRGBColor: 59, constructPath: 91 };

test('reconoce el celeste de Turnitin y el morado del parafraseado, no el negro ni el amarillo', () => {
  assert.equal(r.esColorDeIa('#52c6da'), true);
  assert.equal(r.esColorDeIa('#a37cf0'), true);
  for (const otro of ['#000000', '#ffff00', '#4472c4', '#ff0000', '#191919', 'x']) {
    assert.equal(r.esColorDeIa(otro), false, otro);
  }
});

test('la caja del resaltado sale en coordenadas de la página, y la del texto amarillo no cuenta', () => {
  const fn = [
    OPS.save, OPS.setFillRGBColor, OPS.transform, OPS.constructPath, OPS.restore,
    OPS.save, OPS.setFillRGBColor, OPS.constructPath, OPS.restore,
  ];
  const args = [
    null, ['#52c6da'], [1, 0, 0, 1, 91.9, 758.3], [22, [], new Float32Array([0, 0, 460.75, 10.5])], null,
    null, ['#ffff00'], [22, [], [0, 0, 100, 10]], null,
  ];
  const cajas = r.resaltados(fn, args, OPS);
  assert.equal(cajas.length, 1);
  assert.deepEqual(cajas[0].map((n) => Math.round(n)), [92, 758, 553, 769]);
});

test('las palabras de un renglón se sitúan por su posición, sin cabeceras de Turnitin', () => {
  const palabras = r.palabrasDelRenglon({ str: 'uno dos', transform: [11, 0, 0, 11, 100, 700], width: 70 });
  assert.deepEqual(palabras.map((p) => p.texto), ['uno', 'dos']);
  assert.ok(palabras[0].x < palabras[1].x);
  const cabecera = { str: 'Página 3 de 40 - Entrega de escritura con IA', transform: [11, 0, 0, 11, 0, 0], width: 200 };
  assert.deepEqual(r.palabrasDelRenglon(cabecera), []);
});

test('lee el porcentaje de la portada, también el «*%» de menos del 20 %', () => {
  assert.equal(r.porcentajeDe('Portada 86 % detectado como IA El porcentaje'), 86);
  assert.equal(r.porcentajeDe('*% detectado como IA'), null);
  assert.equal(r.porcentajeDe('12% detected as AI'), 12);
  assert.equal(r.porcentajeDe('Reporte de similitud 25%'), undefined);
});

test('cruza el reporte con el Word aunque el PDF traiga cabeceras de por medio', () => {
  const parrafos = [
    { id: 1, texto: 'La autora escribió este párrafo sin ayuda y quedó limpio del todo.' },
    { id: 2, texto: 'El verdadero desafío dogmático estriba en la imperiosa necesidad de equilibrar la tutela.' },
    { id: 3, texto: 'Un párrafo añadido después que Turnitin nunca vio.' },
  ];
  const limpia = (t) => t.split(/\s+/).map(r.normalizar);
  const p1 = limpia(parrafos[0].texto);
  const p2 = limpia(parrafos[1].texto);
  const ruido = ['página', '3', 'de', '40'];
  const reporte = {
    palabras: [...p1, ...ruido, ...p2].join(' '),
    ia: '0'.repeat(p1.length + ruido.length) + '1'.repeat(p2.length),
  };
  const cruce = r.cruzar(reporte, parrafos);
  const basico = (c) => ({ porcentaje: c.porcentaje, marcado: c.marcado });
  assert.deepEqual(basico(cruce.get(1)), { porcentaje: 0, marcado: false });
  assert.deepEqual(basico(cruce.get(2)), { porcentaje: 100, marcado: true });
  assert.deepEqual(basico(cruce.get(3)), { porcentaje: null, marcado: false });
  assert.deepEqual(cruce.get(2).tramos, [p2.join(' ')]);
  assert.equal(cruce.get(2).tramoMayor, p2.length);
});

test('al bajar la similitud cuenta el párrafo con poco % pero con un tramo copiado', () => {
  const texto =
    'Este párrafo largo lo escribió el equipo con sus palabras y solo copió la independencia de la judicatura frente al poder.';
  const palabras = texto.split(/\s+/).map(r.normalizar);
  const desde = palabras.indexOf('independencia');
  const ia = palabras.map((_, i) => (i >= desde && i < desde + 4 ? '1' : '0')).join('');
  const cruce = r.cruzar({ palabras: palabras.join(' '), ia }, [{ id: 1, texto }]).get(1);
  assert.equal(cruce.marcado, false);
  assert.equal(r.marcadoEnSimilitud(cruce), true);
  assert.equal(r.lineaDeTramos(cruce), ' [Turnitin halló: «independencia de la judicatura»]');
});

test('un PDF que no se puede abrir se rechaza con un motivo que se entiende', async () => {
  assert.equal(r.esPdf(Buffer.from('%PDF-1.7 ...')), true);
  assert.equal(r.esPdf(Buffer.from('PK\u0003\u0004')), false);
  await assert.rejects(() => r.leer(Buffer.from('%PDF-roto')), r.ReporteNoValido);
});

test('los controles avisan de oraciones iguales, vocabulario de modelo y rayas, sin rechazar', () => {
  const avisos = controles.avisosDelParrafo(
    7,
    'La norma exige filtros. El juez decide rápido.',
    'La norma exige filtros. Resulta indispensable, en estrecha relación, que el juez — con calma — decida.',
  );
  assert.equal(avisos.length, 3, avisos.join('\n'));
  assert.match(avisos[0], /1 de 2 oraciones/);
  assert.match(avisos[1], /resulta indispensable/);
  assert.match(avisos[2], /rayas/);
  assert.deepEqual(controles.oraciones('Ruiz et al. (2022) lo dice. Fin.'), ['Ruiz et al. (2022) lo dice.', 'Fin.']);
});

test('«se vio los resultados» y la tabla perdida dan aviso; la remisión corta puede quedar igual (14-oct)', () => {
  const original = 'En la tabla 1 se observaron los resultados. El grupo B mejoró en todas las pruebas.';
  const malo = controles.avisosDelParrafo(3, original, 'Se vio los resultados (1). Todas las pruebas del grupo B salieron mejor.');
  assert.ok(malo.some((a) => /«se vio los»/i.test(a)), malo.join('\n'));
  assert.ok(malo.some((a) => /«tabla 1»/.test(a)), malo.join('\n'));
  const bueno = controles.avisosDelParrafo(3, original, 'En la tabla 1 se observaron los resultados. Todas las pruebas del grupo B salieron mejor.');
  assert.deepEqual(bueno, []);
  assert.deepEqual(controles.avisosDelParrafo(4, 'x', 'Se aplicó a los docentes y se presentan las tablas.'), []);
});

test('las muletillas se cuentan sobre todo lo humanizado, no por tanda', () => {
  const tanda = (n) => Array.from({ length: n }, (_, i) => `Párrafo ${i}: vale decir que el juez decide.`);
  assert.deepEqual(controles.muletillas(tanda(2)), []);
  const muchas = controles.muletillas(tanda(6));
  assert.equal(muchas[0].frase, 'vale decir que');
  assert.equal(muchas[0].veces, 6);
});

// ── El reporte clásico y el recibo (6-oct-2026) ─────────────────────────────

test('el reporte clásico de Turnitin («Informe de originalidad») es de similitud, aunque venga en renglones', () => {
  const portada = 'INFORME DE ORIGINALIDAD\n25%\nÍNDICE DE\nSIMILITUD\n24%\nFUENTES DE INTERNET\n5%\nPUBLICACIONES';
  assert.equal(r.tipoDe(portada), 'similitud');
  assert.equal(r.cabeceraDeSimilitud(portada).porcentaje, 25);
  assert.equal(r.tipoDe('ORIGINALITY REPORT 12% SIMILARITY INDEX'), 'similitud');
});

test('el recibo digital de la entrega se reconoce y no pasa por reporte', () => {
  const recibo = 'Recibo digital\nEste recibo confirma que Turnitin recibió su trabajo. A continuación podrá ver la información';
  assert.equal(r.tipoDe(recibo), null);
  assert.equal(r.esRecibo(recibo), true);
  assert.equal(r.esRecibo('Capítulo I. El problema'), false);
});

// ── El clásico de una entrega en PDF: hojas como foto (6-oct-2026) ──────────

test('las fuentes primarias del clásico se emparejan aunque los números vayan antes y un nombre siga en otra hoja', () => {
  const resumen = [
    '21%\nINDICE DE SIMILITUD\n19%\nFUENTES DE INTERNET\n8%\nPUBLICACIONES\n9%\nTRABAJOS DEL ESTUDIANTE',
    '1 3%\n2 2%\n3 <1%',
    'TESIS.pdf\nINFORME DE ORIGINALIDAD\nFUENTES PRIMARIAS',
    'hdl.handle.net\nFuente de Internet\nSubmitted to Universidad Cesar Vallejo\nTrabajo del estudiante',
    'Villalba Calderon, Hector. "Principio de proporcionalidad',
    // La hoja siguiente: sus números y el resto del nombre.
    '4 <1%\nen la prisión preventiva", Universidad Nacional del Altiplano (Peru)\nPublicación',
    'Excluir citas Activo\nExcluir coincidencias Apagado',
  ].join('\n');
  const cabecera = r.cabeceraDeSimilitud(resumen);
  assert.equal(cabecera.porcentaje, 21);
  assert.deepEqual(cabecera.desglose, { internet: 19, publicaciones: 8, trabajos: 9 });
  assert.deepEqual(
    cabecera.fuentes.map((f) => [f.n, f.porcentaje, f.tipo]),
    [
      [1, '3', 'fuente de internet'],
      [2, '2', 'trabajo del estudiante'],
      [3, '<1', 'publicación'],
    ],
  );
  assert.match(cabecera.fuentes[2].nombre, /^Villalba Calderon.*Altiplano \(Peru\)$/);
});

test('la imagen de una hoja se sitúa en la página por su matriz; un logo pequeño no cuenta', () => {
  const OPS = { save: 1, restore: 2, transform: 3, paintImageXObject: 4 };
  const fn = [1, 3, 4, 2, 1, 3, 4, 2];
  const args = [null, [558, 0, 0, 790, 1, 1], ['img_p1_1'], null, null, [60, 0, 0, 40, 10, 700], ['img_p1_2'], null];
  const imagenes = require('../src/modules/projects/project.reporte-ocr').imagenesDe(fn, args, OPS);
  assert.deepEqual(
    imagenes.map((i) => i.nombre),
    ['img_p1_1'],
  );
});

test('los píxeles de pdfjs pasan a PNG, también el gris de un bit', () => {
  const { aPng } = require('../src/modules/projects/project.reporte-ocr');
  const { PNG } = require('pngjs');
  const rgb = PNG.sync.read(aPng({ width: 2, height: 1, kind: 2, data: Uint8Array.from([255, 0, 0, 0, 0, 255]) }));
  assert.deepEqual([...rgb.data], [255, 0, 0, 255, 0, 0, 255, 255]);
  const bit = PNG.sync.read(aPng({ width: 3, height: 1, kind: 1, data: Uint8Array.from([0b10100000]) }));
  assert.deepEqual([bit.data[0], bit.data[4], bit.data[8]], [255, 0, 255]);
});

test('similitud: los resaltados pastel de Turnitin (dic-2026) cuentan; grises, blancos y el amarillo del Word no', () => {
  for (const c of ['#ecdffe', '#fedce7', '#c1ecdf', '#d6e5fb', '#7533e7', '#cb1476']) {
    assert.equal(r.esColorDeCoincidencia(c), true, c);
  }
  for (const c of ['#fefefe', '#f8f8f8', '#ffffff', '#111111', '#636363', '#ffff00', '#f0f0e8']) {
    assert.equal(r.esColorDeCoincidencia(c), false, c);
  }
});

test('el reporte de Huella IA (11-dic-2026): su portada, su porcentaje y solo su azul claro', () => {
  const portada =
    'Huella IA Motor de detección profesional de IA · Método Acosta | IA & Research REPORTE ' +
    'DOCUMENTO ANALIZADO Mi tesis 43 %\ndel texto fue detectado como IA IA alta';
  assert.equal(r.tipoDe(portada), 'ia');
  assert.equal(r.esDeHuella(portada), true);
  assert.equal(r.porcentajeDeHuella(portada), 43);
  // El de Turnitin no es de Huella.
  assert.equal(r.esDeHuella('45 % detectado como IA'), false);
  assert.equal(r.esColorDeHuella('#9fbdf7'), true);
  for (const otro of ['#2f6ce5', '#0b2a66', '#52c6da', '#e6ebf2', '#dbe4f6', '#ffff00']) {
    assert.equal(r.esColorDeHuella(otro), false, otro);
  }
});

test('ritmo (11-dic-2026): oración de más de 55 palabras, racha de largas y frases cortas dan aviso', () => {
  const palabras = (n, w = 'dato') => Array.from({ length: n }, () => w).join(' ');
  const enorme = `${palabras(60)}.`;
  assert.ok(controles.avisosDelParrafo(1, 'Antes.', enorme).some((a) => /oración de 60 palabras/.test(a)));

  const racha = [palabras(42), palabras(45), palabras(41)].map((o) => `${o}.`).join(' ');
  assert.ok(controles.avisosDelParrafo(1, 'Antes.', racha).some((a) => /3 oraciones seguidas/.test(a)));

  const original = [palabras(32), palabras(30)].map((o) => `${o}.`).join(' ');
  const cortas = [palabras(8), palabras(9), palabras(7), palabras(10)].map((o) => `${o}.`).join(' ');
  assert.ok(controles.avisosDelParrafo(1, original, cortas).some((a) => /frases cortas/.test(a)));
  // Si el original ya era de frases cortas, no se avisa.
  assert.ok(!controles.avisosDelParrafo(1, cortas, cortas).some((a) => /frases cortas/.test(a)));
});

test('conjunto (11-dic-2026): la misma apertura en tres párrafos y muchos conectores de entrada', () => {
  const avisos = controles.avisosDeConjunto([
    [1, 'Los docentes de la red respondieron el cuestionario.'],
    [2, 'Los docentes de inicial también lo hicieron.'],
    [3, 'Los docentes que faltaban lo enviaron después.'],
  ]);
  assert.ok(avisos.some((a) => /¶1, ¶2, ¶3 empiezan igual \(«los docentes…»\)/.test(a)));

  const conectores = controles.avisosDeConjunto(
    ['Asimismo, se vio.', 'Por su parte, se halló.', 'En ese sentido, se dijo.', 'Asimismo, otro.', 'Además, más.'].map(
      (t, i) => [i + 1, t],
    ),
  );
  assert.ok(conectores.some((a) => /5 párrafos humanizados abren con un conector/.test(a)));
});
