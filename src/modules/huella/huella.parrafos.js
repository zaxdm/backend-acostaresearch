'use strict';

const env = require('../../config/env');
const logger = require('../../config/logger');

/**
 * Huella IA mide los párrafos que se acaban de humanizar (11-dic-2026).
 *
 * Para qué: llegar a 0 % a la primera. El asistente del tesista no puede ver
 * qué párrafo seguiría saliendo como IA, y medirlo con Turnitin cuesta una
 * entrega. Huella corre en el mismo servidor: cada vez que se guarda una tanda
 * se le manda el texto nuevo, con el final del párrafo anterior y el comienzo
 * del siguiente (como se entrenó), y lo que da alto se le devuelve al
 * asistente para que lo rehaga antes de darle el Word.
 *
 * Nunca bloquea: si Huella no está configurada, tarda o falla, se devuelve null
 * y se guarda igual. No cuenta en el tope de Huella del tesista.
 */

const ESPERA_MS = 45_000;
const POR_PETICION = 40;

const configurado = () => Boolean(env.HUELLA_URL && env.HUELLA_CLAVE_INTERNA);

/**
 * `parrafos`: [{ texto, antes, despues }]. Devuelve `{ p: [0..1], cuenta }`
 * (`cuenta` es desde qué valor el párrafo suma al % del documento), o null.
 */
async function puntuar(parrafos, { pedir = fetch } = {}) {
  if (!configurado() || parrafos.length === 0) return null;
  const p = [];
  let cuenta = null;
  try {
    for (let i = 0; i < parrafos.length; i += POR_PETICION) {
      const respuesta = await pedir(`${env.HUELLA_URL.replace(/\/$/, '')}/api/puntuar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.HUELLA_CLAVE_INTERNA}` },
        body: JSON.stringify({ parrafos: parrafos.slice(i, i + POR_PETICION) }),
        signal: AbortSignal.timeout(ESPERA_MS),
      });
      if (!respuesta.ok) throw new Error(`Huella respondió ${respuesta.status}`);
      const datos = await respuesta.json();
      if (!Array.isArray(datos?.p)) throw new Error('Huella no devolvió las probabilidades');
      p.push(...datos.p.map(Number));
      cuenta = Number(datos.cuenta) || cuenta;
    }
  } catch (error) {
    logger.warn({ err: error }, 'Huella no pudo medir los párrafos humanizados');
    return null;
  }
  return p.length === parrafos.length ? { p, cuenta: cuenta ?? 0.9 } : null;
}

module.exports = { puntuar, configurado };
