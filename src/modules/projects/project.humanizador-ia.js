'use strict';

/** Controles de ronda del Word subido. Los capítulos y la similitud no pasan por aquí. */
const clave = (reporte) => reporte.id ?? reporte.subidoAt;
const { UMBRAL_MARCADO } = require('./project.reporte-ia');

/** Títulos, tablas y líneas sueltas no cortan la racha: entre dos párrafos de prosa no hay nada que medir. */
const entreProsa = (p) => Boolean(p.nivel || p.enTabla) || String(p.texto ?? '').trim().split(/\s+/).length < 12;

function consecutivos(parrafos, ids) {
  let mejor = [];
  let racha = [];
  for (const p of parrafos) {
    if (!ids.has(p.id) && entreProsa(p)) continue;
    racha = ids.has(p.id) ? [...racha, p.id].slice(-10) : [];
    if (racha.length > mejor.length) mejor = racha;
  }
  return mejor;
}

function seleccionar(parrafos, marcados, reescritos, reporte, estado, insistir = false, saltar = []) {
  const ronda = clave(reporte);
  if (insistir) estado.insistido = ronda;
  const previos = new Set(reporte.humanizadosAntes ?? Object.keys(reescritos)
    .filter((id) => !reescritos[id].at || !(Date.parse(reescritos[id].at) >= Date.parse(reporte.subidoAt)))
    .map(Number));
  const repetidos = marcados.filter((p) => previos.has(p.id));
  // El resultado decide solo la ronda que midió esa prueba, nunca las posteriores.
  if (estado.resultado && estado.resultado.reporte !== ronda) {
    delete estado.resultado;
    delete estado.prueba;
  }
  // Una decisión informada se conserva también en las siguientes llamadas de esta ronda.
  if (estado.insistido === ronda) return { permitidos: new Set(repetidos.map((p) => p.id)), fase: 'insistencia' };
  const prueba = estado.prueba;
  if (prueba && prueba.reporte !== ronda && !estado.resultado) {
    // La numeración puede cambiar al subir otra versión del mismo trabajo.
    const evaluables = parrafos.filter((p) => reescritos[p.id]?.pruebaIa === prueba.reporte && reporte.marcasDocumento?.[p.id] != null);
    const totalPrueba = prueba.total ?? prueba.ids.length;
    if (evaluables.length > 0 && evaluables.length * 2 >= totalPrueba) {
      const limpios = evaluables.filter((p) => reporte.marcasDocumento[p.id] < UMBRAL_MARCADO).length;
      estado.resultado = { reporte: ronda, limpios, total: evaluables.length,
        exito: limpios * 2 >= evaluables.length || repetidos.length < 20, pocos: repetidos.length < 20 };
    } else {
      // Sin cobertura suficiente se prueba el reporte actual, sin pedir otro PDF a ciegas.
      delete estado.prueba;
    }
  }
  if (estado.resultado?.reporte === ronda) {
    const pocos = repetidos.length < 20;
    return {
      ...estado.resultado,
      permitidos: new Set(estado.resultado.exito || pocos ? repetidos.map((p) => p.id) : []),
      fase: estado.resultado.exito || pocos ? 'liberada' : 'material',
      pocos,
    };
  }
  if (!estado.prueba && repetidos.length >= 20) {
    const ids = consecutivos(parrafos, new Set(repetidos.map((p) => p.id)));
    estado.prueba = { reporte: ronda, ids, total: ids.length };
  }
  if (estado.prueba?.reporte === ronda) {
    const ids = estado.prueba.ids;
    const saltados = new Set([...(estado.prueba.saltados ?? []), ...saltar.filter((id) => ids.includes(id))]);
    if (saltados.size) estado.prueba.saltados = [...saltados];
    const faltan = ids.filter((id) => reescritos[id]?.pruebaIa !== ronda && !saltados.has(id));
    return { permitidos: new Set(faltan), fase: faltan.length ? 'prueba' : 'medir', ids };
  }
  return { permitidos: new Set(repetidos.map((p) => p.id)) };
}

/** Prosa sin anclajes comprobables: avisa, nunca completa datos por su cuenta. */
function textoGenerico(parrafos) {
  if (parrafos.length < 15) return false;
  const conApoyo = parrafos.filter((p) => /\d|[«»“”"]|\[AR|\bet\s+al\.|\([^)]*(?:s\.\s*f\.|[A-ZÁÉÍÓÚÑ][\p{L}-]+\s*,)[^)]*\)/u
    .test(p.texto.replace(/^\s*\d+[.)]\s+/, ''))); // el «1.» de una lista no es un dato
  return conApoyo.length * 10 < parrafos.length;
}

module.exports = { seleccionar, textoGenerico };
