'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const env = require('../../config/env');

/** JWT corto; authenticate contrasta su versión con la cuenta vigente. */
function signAccessToken({ userId, role, email, sessionVersion = 0 }) {
  return jwt.sign({ role, email, sessionVersion, typ: 'access' }, env.JWT_ACCESS_SECRET, {
    subject: userId,
    expiresIn: env.JWT_ACCESS_TTL,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });
}

function verifyAccessToken(token) {
  return jwt.verify(token, env.JWT_ACCESS_SECRET, {
    // Fijar el algoritmo: el secreto es simétrico, así que solo HS256 tiene
    // sentido. Sin esto, la verificación depende del valor por defecto de la
    // librería, que un cambio de versión o de tipo de clave podría aflojar.
    algorithms: ['HS256'],
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });
}

/**
 * Refresh token: valor opaco aleatorio. En la BD solo guardamos su SHA-256,
 * así una filtración de la tabla no permite suplantar sesiones.
 */
function generateOpaqueToken(bytes = 48) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Código numérico de un solo uso para verificar el correo.
 * randomInt del módulo crypto reparte de forma uniforme; Math.random no sirve,
 * porque es predecible y no vale para nada relacionado con seguridad.
 */
function generateNumericCode(digits) {
  const maximo = 10 ** digits;
  return String(crypto.randomInt(0, maximo)).padStart(digits, '0');
}

/** Compara dos hashes hex en tiempo constante, sin filtrar por temporización. */
function safeCompareHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

module.exports = {
  signAccessToken,
  verifyAccessToken,
  generateOpaqueToken,
  generateNumericCode,
  hashToken,
  safeCompareHex,
  addDays,
  addMinutes,
};
