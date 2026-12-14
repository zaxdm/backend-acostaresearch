'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { crearVideos, productoDelContexto, enlacesPermitidos, CACHE_VIDEO_MS, TIMEOUT_VIDEO_MS } = require('../src/modules/social-bot/social.videos');
const { limpiarTexto } = require('../src/modules/social-bot/social.text');
const CHAT = 'IAEJzuXsgUw'; const CLAUDE = 'omT_c53FQNM'; const GROK = 'abcdefghijk';
const tutorial = (id, titulo, productos = 'humanizador', extra = {}) => ({ videoUrl: `https://youtu.be/${id}`, titulo, productos, active: true, createdAt: new Date('2026-01-01'), orden: 1, ...extra });
function preparar(filas, respuestas = () => 200) {
  let reloj = 0; const consultas = [];
  const videos = crearVideos({ listar: async () => filas, ahora: () => reloj, fetchImpl: async (url, opciones) => {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://www.youtube.com/oembed');
    assert.equal(u.searchParams.get('format'), 'json');
    assert.ok(opciones.signal instanceof AbortSignal);
    const id = new URL(u.searchParams.get('url')).searchParams.get('v');
    consultas.push(id);
    return { status: await respuestas(id, opciones) };
  } });
  return { videos, consultas, avanzar: (ms) => { reloj += ms; } };
}

test('prefiere los títulos iniciales en ChatGPT, luego Claude, luego Grok; salta 404', async () => {
  const filas = [tutorial(GROK, 'Humanizador Académico en Grok'), tutorial(CLAUDE, 'Humanizador Académico en Claude'), tutorial(CHAT, 'Humanizador Académico en ChatGPT')];
  const p = preparar(filas, (id) => id === CHAT ? 404 : 200);
  const r = await p.videos.vigentes(['humanizador']);
  assert.equal(r.videos.humanizador, `https://youtu.be/${CLAUDE}`);
  assert.deepEqual(p.consultas, [CHAT, CLAUDE]);
});

test('sin título de inicio elige el primero publicado, excluyendo los inactivos y vacíos', async () => {
  const p = preparar([
    tutorial(CHAT, 'Empieza tu tesis en ChatGPT', 'tesis', { active: false }),
    tutorial('', 'Empieza tu tesis en ChatGPT', 'tesis', { videoUrl: '' }),
    tutorial(GROK, 'Una guía posterior', 'tesis', { createdAt: new Date('2026-02-01'), orden: 0 }),
    tutorial(CLAUDE, 'Una guía anterior', 'tesis', { createdAt: new Date('2026-01-01'), orden: 3 }),
  ]);
  assert.equal((await p.videos.vigentes(['tesis'])).videos.tesis, `https://youtu.be/${CLAUDE}`);
  assert.deepEqual(p.consultas, [CLAUDE]);
});

test('similitud elige Baja tu similitud en ChatGPT aunque haya un tutorial común más antiguo', async () => {
  const p = preparar([
    tutorial(GROK, 'Activa tu acceso', '', { createdAt: new Date('2024-01-01') }),
    tutorial(CLAUDE, 'Baja tu similitud en Claude', 'similitud', { createdAt: new Date('2025-01-01') }),
    tutorial(CHAT, 'Baja tu similitud en ChatGPT', 'similitud'),
  ]);
  const r = await p.videos.vigentes(['similitud']);
  assert.equal(r.videos.similitud, `https://youtu.be/${CHAT}`);
  assert.deepEqual(p.consultas, [CHAT]);
});

test('los tutoriales sin productos explícitos no son candidatos de ningún producto', async () => {
  const p = preparar([
    tutorial(CHAT, 'Activa tu acceso', ''),
    tutorial(CLAUDE, 'Conecta tu método a Claude', ''),
    tutorial(GROK, 'Crea tu cuenta en ChatGPT', '   '),
  ]);
  const r = await p.videos.vigentes();
  assert.deepEqual(r.videos, {}); assert.equal(r.permitidos.size, 0);
  assert.deepEqual(p.consultas, []);
});

test('Baja tu similitud respeta ChatGPT, Claude y Grok al descartar videos no disponibles', async () => {
  const p = preparar([
    tutorial(GROK, 'Baja tu similitud en Grok', 'similitud'),
    tutorial(CLAUDE, 'Baja tu similitud en Claude', 'similitud'),
    tutorial(CHAT, 'Baja tu similitud en ChatGPT', 'similitud'),
  ], (id) => id === GROK ? 200 : 404);
  assert.equal((await p.videos.vigentes(['similitud'])).videos.similitud, `https://youtu.be/${GROK}`);
  assert.deepEqual(p.consultas, [CHAT, CLAUDE, GROK]);
});

for (const status of [401, 403, 404]) test(`oEmbed ${status}: sin candidatos disponibles no publica ningún enlace`, async () => {
  const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], () => status);
  const r = await p.videos.vigentes();
  assert.deepEqual(r.videos, {}); assert.equal(r.permitidos.size, 0);
});

test('la disponibilidad se conserva seis horas y después se vuelve a verificar', async () => {
  let status = 200;
  const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], () => status);
  assert.ok((await p.videos.vigentes()).videos.humanizador);
  status = 404;
  p.avanzar(CACHE_VIDEO_MS - 1);
  assert.ok((await p.videos.vigentes()).videos.humanizador); assert.equal(p.consultas.length, 1);
  p.avanzar(1);
  assert.deepEqual((await p.videos.vigentes()).videos, {}); assert.equal(p.consultas.length, 2);
});

test('timeout/red conserva el último resultado conocido, tanto disponible como no disponible', async () => {
  for (const status of [200, 404]) {
    let fallar = false;
    const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], () => {
      if (fallar) throw Object.assign(new Error('timeout simulado'), { name: 'TimeoutError' });
      return status;
    });
    await p.videos.vigentes(); p.avanzar(CACHE_VIDEO_MS); fallar = true;
    assert.equal(Boolean((await p.videos.vigentes()).videos.humanizador), status === 200);
    assert.equal(p.consultas.length, 2);
  }
});

test('sin resultado previo, red/timeout/HTTP temporal permite el video', async () => {
  assert.equal(TIMEOUT_VIDEO_MS, 3000);
  for (const respuesta of [() => { throw new Error('sin red'); }, () => 429, () => 500]) {
    const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], respuesta);
    assert.equal((await p.videos.vigentes()).videos.humanizador, `https://youtu.be/${CHAT}`);
  }
});

test('fetch recibe el plazo de 3 s y un aborto simulado usa el resultado anterior', async (t) => {
  let expirado = false;
  const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], (_id, { signal }) => {
    if (expirado) signal.throwIfAborted();
    return 404;
  });
  await p.videos.vigentes(); p.avanzar(CACHE_VIDEO_MS); expirado = true;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, TIMEOUT_VIDEO_MS);
    return AbortSignal.abort(Object.assign(new Error('plazo simulado'), { name: 'TimeoutError' }));
  });
  assert.deepEqual((await p.videos.vigentes()).videos, {});
});

test('un video descartado se puede recuperar tras las seis horas', async () => {
  let status = 404;
  const p = preparar([tutorial(CHAT, 'Humanizador Académico en ChatGPT')], () => status);
  assert.deepEqual((await p.videos.vigentes()).videos, {});
  status = 200; p.avanzar(CACHE_VIDEO_MS);
  assert.equal((await p.videos.vigentes()).videos.humanizador, `https://youtu.be/${CHAT}`);
});

test('editar o retirar un tutorial cambia la lista permitida sin esperar a la caché de disponibilidad', async () => {
  const filas = [tutorial(CHAT, 'Humanizador Académico en ChatGPT')];
  const p = preparar(filas);
  let r = await p.videos.vigentes();
  for (const url of [`https://youtu.be/${CHAT}`, `https://youtube.com/watch?v=${CHAT}`, `https://www.youtube.com/watch?v=${CHAT}`]) {
    assert.equal(limpiarTexto(`Mira ${url}`, 'https://example.com', r.permitidos).texto, `Mira ${url}`);
  }
  filas[0].videoUrl = `https://youtu.be/${CLAUDE}`;
  r = await p.videos.vigentes();
  assert.equal(r.permitidos.has(`https://youtu.be/${CHAT}`), false);
  assert.equal(r.permitidos.has(`https://youtu.be/${CLAUDE}`), true);
  assert.doesNotMatch(limpiarTexto(`Mira https://youtu.be/${CHAT}`, 'https://example.com', r.permitidos).texto, /IAEJzuXsgUw/);
  filas[0].active = false;
  assert.equal((await p.videos.vigentes()).permitidos.size, 0);
});

test('cada uno de los siete productos recibe su video y Tesis en pareja comparte tesis', async () => {
  const productos = ['humanizador', 'tesis', 'informe', 'articulo', 'revision', 'tsp', 'similitud'];
  const filas = productos.map((producto, i) => tutorial(`video00000${i}`, `Empieza tu ${producto} en ChatGPT`, producto));
  const p = preparar(filas);
  const r = await p.videos.vigentes();
  assert.equal(Object.keys(r.videos).length, 7);
  for (const [i, producto] of productos.entries()) assert.equal(r.videos[producto], `https://youtu.be/video00000${i}`);
  const pareja = await p.videos.paraContexto([{ texto: 'Quiero información de Tesis en pareja' }]);
  assert.equal(pareja.producto, 'tesis');
  assert.equal(pareja.permitidos.size, 3); assert.ok(!pareja.permitidos.has(r.videos.humanizador));
});

test('un tutorial para varios productos verifica el ID una sola vez aunque las consultas sean simultáneas', async () => {
  const p = preparar([tutorial(CHAT, 'Empieza tu trabajo en ChatGPT', 'tesis,informe')]);
  await Promise.all([p.videos.vigentes(), p.videos.vigentes()]);
  assert.deepEqual(p.consultas, [CHAT]);
});

test('el contexto reciente decide el producto sin cambiar a tesis por pedir otro video', () => {
  assert.equal(productoDelContexto([{ texto: 'Método de Tesis' }, { texto: 'Quiero Informes' }, { texto: 'Puedes enviarme video disponible' }]), 'informe');
  assert.equal(productoDelContexto([{ texto: 'Artículo de revisión sistemática' }]), 'revision');
  assert.equal(productoDelContexto([{ texto: 'Humanizar mi informe' }]), 'informe');
  assert.equal(productoDelContexto([{ texto: 'El video de similitud para mi tesis' }]), 'similitud');
  assert.equal(productoDelContexto([{ texto: 'Hola' }]), null);
});

test('la lista rechaza enlaces desconocidos, modificados o de otro dominio', () => {
  const permitidos = enlacesPermitidos({ humanizador: `https://youtu.be/${CHAT}` });
  for (const url of [`https://youtu.be/${GROK}`, `https://www.youtube.com/watch?v=${CHAT}&otra=cosa`, `https://youtube.com.ejemplo.com/watch?v=${CHAT}`, 'https://www.youtube.com/watch?v=bDs9JrQCG5U']) {
    const r = limpiarTexto(`Mira ${url}`, 'https://example.com', permitidos);
    assert.ok(!r.texto.includes(url)); assert.equal(r.humano, true);
  }
});
