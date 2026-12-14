'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sistema } = require('../src/modules/social-bot/social.prompt');

// El 23-nov Groq dividió mal los céntimos («S/ 159.90»): el catálogo le llega ya escrito.
test('el bot recibe el catálogo con soles, dólares y meses ya escritos, sin céntimos', () => {
  const s = sistema({ appUrl: 'https://acosta.example', planes: [
    { name: 'Método de Tesis', priceCents: 15900, priceUsdCents: 4630, durationDays: 360, currency: 'PEN', description: 'larga' },
    { name: 'Informes', priceCents: 8000, priceUsdCents: 2330, durationDays: 150 },
    { name: 'IA Estándar', priceCents: 5990, priceUsdCents: null, durationDays: 30 },
    { name: 'Edición mensual', priceCents: 3400, priceUsdCents: 1000, durationDays: 30, docsPorMes: 10 },
  ] });
  const catalogo = JSON.parse(s.slice(s.indexOf('[', s.indexOf('Catálogo vigente'))));
  assert.deepEqual(catalogo, [
    { producto: 'Método de Tesis', precio: 'S/ 159.00', dolares: '46.30 USD', duracion: '12 meses' },
    { producto: 'Informes', precio: 'S/ 80.00', dolares: '23.30 USD', duracion: '5 meses' },
    { producto: 'IA Estándar', precio: 'S/ 59.90', duracion: '1 mes' },
    { producto: 'Edición mensual', precio: 'S/ 34.00', dolares: '10.00 USD', duracion: '1 mes', documentosAlMes: 10 },
  ]);
  assert.doesNotMatch(s, /priceCents|PEN"/);
  assert.match(s, /Hotmart/);
  assert.match(s, /923 095 940/);
});

test('sin catálogo (base caída) las instrucciones siguen armándose', () => {
  assert.match(sistema({ appUrl: 'https://acosta.example', planes: undefined }), /Catálogo vigente[^\n]*\[\]$/);
});

test('el prompt usa videos vigentes por producto y no contiene enlaces fijos ni marcadores', () => {
  const videos = { humanizador: 'https://youtu.be/IAEJzuXsgUw' };
  const texto = sistema({ planes: [], appUrl: 'https://acosta.example', videos });
  assert.match(texto, /IAEJzuXsgUw/);
  assert.doesNotMatch(texto, /bDs9JrQCG5U|jB9ULwMiJTo|VIDEO DEMOSTRATIVO/);
  assert.match(texto, /Sin video.*sin enlace ni marcador/);
  assert.match(texto, /No envíes videos de otros productos que no pidió/);
  const vacio = sistema({ planes: [], appUrl: 'https://acosta.example' });
  assert.doesNotMatch(vacio, /youtu\.be|youtube\.com/);
});

test('el bot conoce todos los productos y ofrece Informes para informes, no el Método de Tesis (11-dic-2026)', () => {
  const { sistema } = require('../src/modules/social-bot/social.prompt');
  const texto = sistema({ planes: [], appUrl: 'https://x' });
  for (const p of ['Informes:', 'TSP', 'Artículos de revisión', 'Edición y Traducción', 'Huella IA', 'Epicuro.ai', 'Tesis en pareja']) assert.ok(texto.includes(p), p);
  assert.match(texto, /Informes, monografías, trabajos de curso o de prácticas = Informes\. Si además quiere humanizar o bajar la similitud de esos trabajos él mismo, también Informes, no el Método de Tesis/);
});
