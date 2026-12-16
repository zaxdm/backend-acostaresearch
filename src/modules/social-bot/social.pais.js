'use strict';
// País del cliente por el prefijo de su número de WhatsApp (15-dic-2026): a Patty de Bolivia (+591)
// el bot le dio el Yape porque solo sabía del país si el cliente lo decía.
const PREFIJOS = [
  ['591', 'Bolivia'], ['593', 'Ecuador'], ['595', 'Paraguay'], ['598', 'Uruguay'],
  ['502', 'Guatemala'], ['503', 'El Salvador'], ['504', 'Honduras'], ['505', 'Nicaragua'],
  ['506', 'Costa Rica'], ['507', 'Panamá'], ['51', 'Perú'], ['52', 'México'], ['53', 'Cuba'],
  ['54', 'Argentina'], ['55', 'Brasil'], ['56', 'Chile'], ['57', 'Colombia'], ['58', 'Venezuela'],
  ['34', 'España'], ['39', 'Italia'], ['1', 'Estados Unidos, Canadá o el Caribe'],
];
const PAISES_ISO = {
  PE: 'Perú', BO: 'Bolivia', EC: 'Ecuador', PY: 'Paraguay', UY: 'Uruguay',
  GT: 'Guatemala', SV: 'El Salvador', HN: 'Honduras', NI: 'Nicaragua',
  CR: 'Costa Rica', PA: 'Panamá', MX: 'México', CU: 'Cuba', AR: 'Argentina',
  BR: 'Brasil', CL: 'Chile', CO: 'Colombia', VE: 'Venezuela', ES: 'España',
  IT: 'Italia', US: 'Estados Unidos', CA: 'Canadá', DO: 'República Dominicana',
};

/** WhatsApp trae teléfono o BSUID; en Messenger e Instagram el contacto es un id sin país. */
function paisDelContacto({ canal, contacto } = {}) {
  if (canal !== 'whatsapp') return null;
  const valor = String(contacto || '').trim();
  const iso = /^([A-Z]{2})\./.exec(valor)?.[1];
  if (iso && /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]+$/.test(valor)) {
    return { nombre: PAISES_ISO[iso] || 'otro país', peru: iso === 'PE' };
  }
  // No convertir alias ni identificadores con letras en supuestos teléfonos.
  if (!/^\+?\d[\d\s()-]*$/.test(valor)) return null;
  const numero = valor.replace(/\D/g, '');
  if (numero.length < 8 || numero.length > 20) return null;
  const hallado = PREFIJOS.find(([p]) => numero.startsWith(p));
  return { nombre: hallado ? hallado[1] : 'otro país', peru: hallado?.[0] === '51' };
}

module.exports = { paisDelContacto };
