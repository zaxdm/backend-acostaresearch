'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { seleccionar, textoGenerico } = require('../src/modules/projects/project.humanizador-ia');
const controles = require('../src/modules/projects/project.humanizado-controles');

function rondaDePrueba({ cantidad = 30, guardados = 10, ubicados = 10, porcentaje = 100 } = {}) {
  const parrafos = Array.from({ length: cantidad }, (_, i) => ({ id: i + 1 }));
  return {
    parrafos,
    reescritos: Object.fromEntries(parrafos.map(({ id }) => [id, id <= guardados ? { pruebaIa: 'r1' } : {}])),
    reporte: { id: 'r2', humanizadosAntes: parrafos.map((p) => p.id),
      marcasDocumento: Object.fromEntries(parrafos.map(({ id }) => [id, id <= guardados && id > ubicados ? null : porcentaje])) },
    estado: { prueba: { reporte: 'r1', ids: parrafos.slice(0, 10).map((p) => p.id) } },
  };
}

test('corrección 2: evalúa nueve guardados aunque uno haya sido rechazado o saltado', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba({ guardados: 9 });
  for (let id = 1; id <= 5; id += 1) reporte.marcasDocumento[id] = 0;
  const r = seleccionar(parrafos, parrafos.slice(5), reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.total, 9);
  assert.equal(r.limpios, 5);
});

test('corrección 2: evalúa si solo la mitad de la prueba está guardada y ubicada', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba({ ubicados: 5 });
  for (let id = 1; id <= 3; id += 1) reporte.marcasDocumento[id] = 0;
  const r = seleccionar(parrafos, parrafos.slice(3), reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.total, 5);
  assert.equal(r.limpios, 3);
});

test('corrección 2: con menos de la mitad medible reserva otra prueba en el reporte actual', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba({ ubicados: 4 });
  const r = seleccionar(parrafos, parrafos.slice(10), reescritos, reporte, estado);
  assert.equal(r.fase, 'prueba');
  assert.equal(estado.prueba.reporte, 'r2');
  assert.deepEqual(r.ids, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
});

test('corrección 2: saltar lo único que falta termina la prueba de esta ronda', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba({ guardados: 9 });
  reporte.id = 'r1';
  const r = seleccionar(parrafos, parrafos, reescritos, reporte, estado, false, [10]);
  assert.equal(r.fase, 'medir');
  assert.equal(r.permitidos.size, 0);
  assert.equal(seleccionar(parrafos, parrafos, reescritos, reporte, estado).fase, 'medir');
});

test('corrección 3: el resultado no bloquea cinco repetidos en el reporte siguiente', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba();
  estado.resultado = { reporte: 'r2', exito: false, total: 10, limpios: 0 };
  reporte.id = 'r3';
  const r = seleccionar(parrafos, parrafos.slice(0, 5), reescritos, reporte, estado);
  assert.equal(r.fase, undefined);
  assert.equal(r.permitidos.size, 5);
});

test('corrección 3: ni un éxito ni un fracaso libera o bloquea veinte repetidos de la ronda siguiente', () => {
  for (const exito of [true, false]) {
    const { parrafos, reescritos, reporte, estado } = rondaDePrueba();
    estado.resultado = { reporte: 'r2', exito, total: 10, limpios: exito ? 10 : 0 };
    reporte.id = 'r3';
    const r = seleccionar(parrafos, parrafos, reescritos, reporte, estado);
    assert.equal(r.fase, 'prueba');
    assert.equal(estado.prueba.reporte, 'r3');
    assert.equal(r.permitidos.size, 10);
  }
});

test('corrección 3: el reporte que mide libera menos de veinte repetidos aunque la prueba haya fallado', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba();
  const r = seleccionar(parrafos, parrafos.slice(0, 19), reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.permitidos.size, 19);
});

test('corrección 4: limpio usa UMBRAL_MARCADO, incluye 19 % y excluye 20 %', () => {
  const { parrafos, reescritos, reporte, estado } = rondaDePrueba();
  for (let id = 1; id <= 5; id += 1) reporte.marcasDocumento[id] = 19;
  reporte.marcasDocumento[6] = 20;
  const r = seleccionar(parrafos, parrafos.slice(5), reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.limpios, 5);
});

test('corrección 1: la evaluación ubica las entradas con pruebaIa aunque cambien los números', () => {
  const { parrafos, reporte, estado } = rondaDePrueba();
  const reescritos = Object.fromEntries(parrafos.map(({ id }) => [id, id >= 11 && id <= 20 ? { pruebaIa: 'r1' } : {}]));
  for (let id = 11; id <= 15; id += 1) reporte.marcasDocumento[id] = 0;
  const r = seleccionar(parrafos, parrafos.filter((p) => reporte.marcasDocumento[p.id] > 0), reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.limpios, 5);
});

test('la prueba elige una ventana consecutiva real, sin saltar párrafos limpios', () => {
  const parrafos = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, texto: prosa }));
  const ids = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30];
  const marcados = parrafos.filter((p) => ids.includes(p.id));
  const reescritos = Object.fromEntries(ids.map((id) => [id, {}]));
  const r = seleccionar(parrafos, marcados, reescritos, { id: 'r1', humanizadosAntes: ids }, {});
  assert.deepEqual(r.ids, [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
});

test('los subtítulos no cortan la prueba: sale del cuerpo y no de las conclusiones', () => {
  // Tres párrafos por apartado, como la tesis del 18-dic-2026; al final, ocho conclusiones seguidas.
  const parrafos = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, texto: i < 32 && i % 4 === 0 ? '1.1 Subtítulo' : prosa }));
  const marcados = parrafos.filter((p) => p.texto === prosa);
  const ids = marcados.map((p) => p.id);
  const r = seleccionar(parrafos, marcados, Object.fromEntries(ids.map((id) => [id, {}])), { id: 'r1', humanizadosAntes: ids }, {});
  assert.deepEqual(r.ids, [2, 3, 4, 6, 7, 8, 10, 11, 12, 14]);
});

test('no confunde un párrafo que no se pudo cruzar con uno limpio; la insistencia permite seguir', () => {
  const estado = { prueba: { reporte: 'r1', ids: [1, 2] } };
  const reescritos = { 1: { pruebaIa: 'r1' }, 2: { pruebaIa: 'r1' } };
  const reporte = { id: 'r2', humanizadosAntes: [1, 2], marcasDocumento: { 1: 0, 2: null } };
  const r = seleccionar([{ id: 1 }, { id: 2 }], [{ id: 2 }], reescritos, reporte, estado);
  assert.equal(r.fase, 'liberada');
  assert.equal(r.total, 1);
  assert.equal(r.limpios, 1);
  assert.equal(seleccionar([{ id: 1 }, { id: 2 }], [{ id: 2 }], reescritos, reporte, estado, true).fase, 'insistencia');
});

const prosa = 'Las familias del barrio describen las dificultades de acceso durante las visitas del equipo investigador.';
test('texto genérico: umbral de 15 párrafos y menos del 10 %, contando cada tipo de anclaje', () => {
  const parrafos = Array.from({ length: 20 }, () => ({ texto: prosa }));
  assert.equal(textoGenerico(parrafos.slice(0, 14)), false);
  assert.equal(textoGenerico(parrafos.slice(0, 15)), true);
  parrafos[0].texto += ' En 2024.';
  assert.equal(textoGenerico(parrafos), true);
  for (const apoyo of ['(Pérez, s. f.)', '32 familias', '«acceso»', '"acceso"', '[AR12345678]', '(Pérez, 2023)', 'Pérez et al.']) {
    parrafos[1].texto = `${prosa} ${apoyo}`;
    assert.equal(textoGenerico(parrafos), false, apoyo);
  }
});

test('texto genérico: la numeración de una lista no cuenta como dato', () => {
  const parrafos = Array.from({ length: 20 }, (_, i) => ({ texto: `${i + 1}. ${prosa}` }));
  assert.equal(textoGenerico(parrafos), true);
});

function entradas(cantidad = 10, uniformes = 7, originalesUniformes = false) {
  return Array.from({ length: cantidad }, (_, i) => {
    const base = `${prosa} ${prosa} ${prosa}`;
    return [i + 1, i < uniformes ? `${prosa} ${prosa}` : base, originalesUniformes ? `${prosa} ${prosa}` : base];
  });
}

test('aviso de molde: 10 párrafos, 70 % con dos oraciones y contraste con el original', () => {
  assert.match(controles.avisosDeConjunto(entradas()).join('\n'), /MOLDE DE ORACIONES: 7 de 10.*2 oraciones/);
  assert.doesNotMatch(controles.avisosDeConjunto(entradas(9, 7)).join('\n'), /MOLDE DE ORACIONES/);
  assert.doesNotMatch(controles.avisosDeConjunto(entradas(10, 6)).join('\n'), /MOLDE DE ORACIONES/);
  assert.doesNotMatch(controles.avisosDeConjunto(entradas(10, 7, true)).join('\n'), /MOLDE DE ORACIONES/);
  assert.doesNotMatch(controles.avisosDeConjunto(entradas().map(([id, t]) => [id, t])).join('\n'), /MOLDE DE ORACIONES/);
  assert.equal(controles.oraciones(`1. ${prosa} ${prosa}`).length, 2);
});

test('aviso de enlaces: compara con el original, advierte de los cinco enlaces y nunca pide frases cortas', () => {
  for (const enlace of ['porque', 'de modo que', 'ya que', 'así que', 'por eso']) {
    const xs = entradas(10, 6).map(([id, t, original]) => [id, `${t} ${enlace} se visita el barrio.`, original]);
    const aviso = controles.avisosDeConjunto(xs).filter((a) => a.startsWith('MOLDE DE ENLACES')).join('\n');
    assert.match(aviso, /creció de 0 a 10/);
    assert.match(aviso, /no .*partas en frases cortas/);
    assert.doesNotMatch(controles.avisosDeConjunto(xs.map(([id, t]) => [id, t, t])).join('\n'), /MOLDE DE ENLACES/);
  }
});
