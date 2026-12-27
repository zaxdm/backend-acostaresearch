'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { crearTranscripciones, transcribir } = require('../src/modules/social-bot/social.transcripcion');

const NOW = new Date('2026-12-27T15:00:00Z');
const ok = (body, headers = {}) => ({ ok: true, status: 200, headers: new Headers(headers), json: async () => body, arrayBuffer: async () => new ArrayBuffer(10), body: null });

function base({ video = { id: '555', url: 'https://video.fbcdn.net/v.mp4', segundos: 60 }, groq = () => ok({ text: '  Hola,  te enseño   a bajar la IA ' }) } = {}) {
  const filas = new Map();
  const db = { socialPublicacion: {
    async findUnique({ where }) { return filas.has(where.postId) ? { ...filas.get(where.postId) } : null; },
    async upsert({ where, create, update }) { filas.set(where.postId, { ...(filas.get(where.postId) || create), ...(filas.has(where.postId) ? update : {}), updatedAt: NOW }); },
  } };
  const llamadas = { meta: 0, groq: 0, descargas: 0 };
  const transport = { async videoDelPost() { llamadas.meta++; if (video instanceof Error) throw video; return video; } };
  const fetchImpl = async (url, opciones = {}) => {
    if (url.startsWith('https://api.groq.com')) { llamadas.groq++; return groq(opciones); }
    llamadas.descargas++; return ok({});
  };
  let reloj = NOW;
  const t = crearTranscripciones({ db, transport, clave: 'gsk', fetchImpl, ahora: () => reloj });
  return { t, filas, llamadas, avanzar: (ms) => { reloj = new Date(reloj.getTime() + ms); } };
}

test('transcribe el video del post una sola vez y lo guarda con el texto de la publicación', async () => {
  const p = base();
  assert.equal(await p.t.delPost('111_222', {}, 'Comenta SKILL'), 'Hola, te enseño a bajar la IA');
  assert.equal(await p.t.delPost('111_222', {}, 'Comenta SKILL'), 'Hola, te enseño a bajar la IA');
  assert.deepEqual(p.llamadas, { meta: 1, groq: 1, descargas: 1 });
  assert.equal(p.filas.get('111_222').estado, 'LISTO');
  assert.deepEqual(await p.t.guardado('111_222'), { publicacion: 'Comenta SKILL', video: 'Hola, te enseño a bajar la IA' });
});

test('post sin video o video largo: se guarda y no se vuelve a preguntar', async () => {
  const sin = base({ video: null });
  assert.equal(await sin.t.delPost('1_2', {}), '');
  assert.equal(await sin.t.delPost('1_2', {}), '');
  assert.equal(sin.llamadas.meta, 1); assert.equal(sin.filas.get('1_2').estado, 'SIN_VIDEO');
  const largo = base({ video: { id: '5', url: 'https://v.mp4', segundos: 3600 } });
  assert.equal(await largo.t.delPost('1_2', {}), '');
  assert.equal(largo.llamadas.groq, 0); assert.equal(largo.filas.get('1_2').estado, 'LARGO');
});

test('un error se reintenta pasada una hora y como máximo tres veces', async () => {
  const p = base({ groq: () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'Rate limit' } }) }) });
  assert.equal(await p.t.delPost('1_2', {}), '');
  assert.equal(p.filas.get('1_2').estado, 'ERROR'); assert.match(p.filas.get('1_2').error, /Rate limit/);
  await p.t.delPost('1_2', {});
  assert.equal(p.llamadas.groq, 1);
  for (let i = 0; i < 4; i++) { p.avanzar(3600001); await p.t.delPost('1_2', {}); }
  assert.equal(p.llamadas.groq, 3); assert.equal(p.filas.get('1_2').intentos, 3);
});

test('sin clave de Groq o con un ID raro no hace nada', async () => {
  const p = base();
  const sinClave = crearTranscripciones({ db: {}, transport: {}, clave: '' });
  assert.equal(await sinClave.delPost('1_2', {}), '');
  assert.equal(await p.t.delPost('../x', {}), '');
  assert.equal(await p.t.guardado('../x'), null);
  assert.equal(p.llamadas.meta, 0);
});

test('transcribir manda el archivo a Whisper en español; si pesa demasiado, la dirección', async () => {
  const pedidos = [];
  const fetchImpl = async (url, opciones = {}) => {
    if (url.startsWith('https://api.groq.com')) { pedidos.push(opciones); return ok({ text: 'hola' }); }
    return url.includes('grande') ? ok({}, { 'content-length': String(50 * 1024 * 1024) }) : ok({});
  };
  assert.equal(await transcribir('https://v.mp4', { clave: 'gsk', fetchImpl }), 'hola');
  const form = pedidos[0].body;
  assert.equal(pedidos[0].headers.Authorization, 'Bearer gsk');
  assert.equal(form.get('language'), 'es'); assert.equal(form.get('model'), 'whisper-large-v3-turbo');
  assert.ok(form.get('file')); assert.equal(form.get('url'), null);
  await transcribir('https://grande.mp4', { clave: 'gsk', fetchImpl });
  assert.equal(pedidos[1].body.get('url'), 'https://grande.mp4'); assert.equal(pedidos[1].body.get('file'), null);
});
