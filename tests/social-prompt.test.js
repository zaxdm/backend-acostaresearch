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

// 15-dic-2026: a Patty de Bolivia (+591) el bot le dio el Yape; el país sale del prefijo de WhatsApp.
test('el país sale del prefijo de WhatsApp y fuera del Perú el prompt prohíbe el Yape', () => {
  const { paisDelContacto } = require('../src/modules/social-bot/social.pais');
  assert.deepEqual(paisDelContacto({ canal: 'whatsapp', contacto: '59171109466' }), { nombre: 'Bolivia', peru: false });
  assert.deepEqual(paisDelContacto({ canal: 'whatsapp', contacto: '593967597526' }), { nombre: 'Ecuador', peru: false });
  assert.deepEqual(paisDelContacto({ canal: 'whatsapp', contacto: '51933297163' }), { nombre: 'Perú', peru: true });
  assert.equal(paisDelContacto({ canal: 'whatsapp', contacto: '447700900123' }).nombre, 'otro país');
  assert.equal(paisDelContacto({ canal: 'facebook', contacto: '59171109466' }), null);
  const fuera = sistema({ planes: [], appUrl: 'https://x', pais: { nombre: 'Bolivia', peru: false } });
  assert.match(fuera, /prefijo de su número de WhatsApp: Bolivia\. Está fuera del Perú[^\n]*nunca le ofrezcas Yape/);
  assert.match(sistema({ planes: [], appUrl: 'https://x', pais: { nombre: 'Perú', peru: true } }), /prefijo de su número de WhatsApp: Perú\.$/m);
  assert.doesNotMatch(sistema({ planes: [], appUrl: 'https://x' }), /prefijo de su número/);
});

test('el Live fuera del Perú es S/ 110 por Hotmart y ese enlace pasa el filtro (24-nov / 15-dic-2026)', () => {
  const url = 'https://pay.hotmart.com/S107921285K?offDiscount=METODO110';
  assert.match(sistema({ planes: [], appUrl: 'https://x', liveExtranjeroUrl: url }), /Precio del Live fuera del Perú: el Método de Tesis cuesta S\/ 110 por 12 meses[^\n]*METODO110/);
  assert.doesNotMatch(sistema({ planes: [], appUrl: 'https://x' }), /S\/ 110/);
  const { limpiarTexto } = require('../src/modules/social-bot/social.text');
  const texto = `Desde Bolivia pagas por Hotmart: ${url}`;
  assert.deepEqual(limpiarTexto(texto, 'https://x', new Set([url])), { texto, humano: false, nada: false });
  assert.equal(limpiarTexto(texto, 'https://x', new Set()).humano, true);
});

// 15-dic-2026: el bot decía «No entregamos reportes de Turnitin»; sí lo pasamos por S/ 15.
test('el bot ofrece pasar por Turnitin a S/ 15 y ya no lo prohíbe', () => {
  const s = sistema({ planes: [], appUrl: 'https://acosta.example' });
  assert.match(s, /Pasar por Turnitin[^\n]*S\/ 15[^\n]*30 minutos[^\n]*4\.50 USD/);
  assert.doesNotMatch(s, /ofrezcas reportes de Turnitin/);
  assert.match(s, /No garantices porcentajes de detección/);
});
