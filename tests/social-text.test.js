'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { noNecesitaRespuesta, compartenTelefono, montosNoPermitidos, limpiarTexto } = require('../src/modules/social-bot/social.text');

test('acuses repetidos y con signos callan tras pedir un documento o terminar la explicación', () => {
  const acuses = ['okok', 'OK OK!!', 'oki', 'okey', 'oka', 'ya ya', 'dale', 'entendido', 'de acuerdo', 'perfecto', '¡PERFECTO, PERFECTO! 🙌', 'okeyyy', 'okokok', 'dale dale', 'oki 👍', 'perfecto, gracias'];
  for (const previo of ['Envíame tu Word…', '¿Me envías tu Word?', '¿Puedes mandarme la captura? 🙌', '¿Podrías enviarme tu correo?', '¿Quieres enviar tu Word?', 'Envíame tu Word, ¿de acuerdo?', 'Aquí tienes el video.']) {
    for (const acuse of acuses) assert.equal(noNecesitaRespuesta(acuse, previo), true, `${acuse} / ${previo}`);
  }
});

test('un acuse solo responde a una pregunta final de sí/no que ofrece ayuda', () => {
  for (const previo of ['¿Te ayudo con la compra?', '¿Quieres que te pase los planes? 🙌', '¿Te gustaría probarlo?', '¿Te paso el enlace?']) {
    for (const acuse of ['ok', 'Okok', 'dale', 'perfecto']) assert.equal(noNecesitaRespuesta(acuse, previo), false, `${acuse} / ${previo}`);
  }
  for (const previo of ['¿Qué necesitas?', '¿Cuál es tu universidad?', '¿Te ayudo? Aquí tienes el video.', 'Gracias.']) {
    assert.equal(noNecesitaRespuesta('ok', previo), true, previo);
  }
  assert.equal(noNecesitaRespuesta('Okok, ¿cuánto cuesta?', 'Envíame tu Word'), false);
});

// 21-dic-2026: «El remanente de $16.30…» y «El número +51 947 280 339 necesita que lo ayuden».
test('detecta montos que no son precios del catálogo ni fijos del prompt', () => {
  const planes = [{ priceCents: 15900, priceUsdCents: 4630 }, { priceCents: 5990 }];
  for (const t of ['$ 16.30', '$16', 'US$ 16', 'S/ 16.30', '16 dólares', '20 soles', 'S/ 159.90', 'S/ 1,200.00', '30 USD'])
    assert.notDeepEqual(montosNoPermitidos(t, planes), [], t);
  for (const t of ['S/ 159', 'S/159.00', 'S/ 159,00', 'S/. 59.90', '46.30 USD', 'USD 46.30', 'S/ 100 por 12 meses', 'S/ 150', 'S/ 110', 'S/ 15 por revisión',
    'unos 4.50 USD', 'Yapea al 923 095 940', '12 meses, 5 consultas, 30 minutos', '20% de descuento', 'https://example.com/planes?x=$16'])
    assert.deepEqual(montosNoPermitidos(t, planes), [], t);
  assert.deepEqual(limpiarTexto('El remanente de $16.30 es tuyo', 'https://x', new Set(), { planes }), { texto: '', humano: true, nada: false, montoInventado: true });
  assert.deepEqual(limpiarTexto('Es S/ 159 por 12 meses', 'https://x', new Set(), { planes }), { texto: 'Es S/ 159 por 12 meses', humano: false, nada: false });
});

test('reconoce el teléfono de otra persona, pero no el 923 095 940 ni cifras cortas', () => {
  for (const t of ['El número +51 947 280 339 Necesita que lo ayuden', '947280339', '947-280-339', '+57 300 123 4567', 'llama al (01) 234 5678'])
    assert.equal(compartenTelefono(t), true, t);
  for (const t of ['Hola Benicio', 'Yapea al 923 095 940', '+51 923 095 940', 'mi DNI 12345678', 'S/ 159 por 12 meses', '21-12-2026', 'operación 1234'])
    assert.equal(compartenTelefono(t), false, t);
});
