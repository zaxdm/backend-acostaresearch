'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { noNecesitaRespuesta } = require('../src/modules/social-bot/social.text');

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
