const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ARCHIVO = path.join(__dirname, '../infra/vigia-externo/index.js');
const API = 'https://api.acostaresearch.com/api/v1/health';

// El Worker es un módulo ES sin package.json propio: se carga desde su texto.
const cargar = async () => {
  const codigo = fs.readFileSync(ARCHIVO, 'utf8');
  return (await import(`data:text/javascript;base64,${Buffer.from(codigo).toString('base64')}`)).default;
};

/** Una revisión completa, sin red ni esperas. `api` decide cada intento: true = 200. */
async function revisar(t, api, inicial = null) {
  const esperas = [];
  const avisos = [];
  const registros = [];
  let intentos = 0;
  let estado = inicial;

  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    esperas.push(ms);
    queueMicrotask(fn);
  });
  t.mock.method(AbortSignal, 'timeout', () => undefined);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', (...datos) => registros.push(datos));
  t.mock.method(globalThis, 'fetch', async (url, opciones) => {
    if (String(url) === API) {
      const bien = api[intentos];
      intentos += 1;
      return new Response('', { status: bien ? 200 : 503 });
    }
    if (opciones?.method === 'POST') avisos.push(JSON.parse(opciones.body));
    return new Response('', { status: 200 });
  });

  const env = {
    NTFY_TOPIC: 'prueba',
    NTFY_URL: 'https://ntfy.invalid',
    ESTADO: {
      get: async (clave) => (clave === 'api' ? estado : null),
      put: async (_clave, valor) => { estado = JSON.parse(valor); },
      delete: async () => { estado = null; },
    },
  };
  const vigia = await cargar();
  let trabajo;
  await vigia.scheduled({}, env, { waitUntil: (p) => { trabajo = p; } });
  await trabajo;
  return { esperas, avisos, registros, intentos, estado };
}

test('si responde a la primera no espera, no avisa y no anota nada', async (t) => {
  const r = await revisar(t, [true]);
  assert.equal(r.intentos, 1);
  assert.deepEqual(r.esperas, []);
  assert.deepEqual(r.avisos, []);
  assert.deepEqual(r.registros, []);
});

test('si se recupera en el último intento no avisa, pero el fallo queda registrado', async (t) => {
  const r = await revisar(t, [false, false, false, true]);
  assert.equal(r.intentos, 4);
  assert.deepEqual(r.avisos, []);
  assert.equal(r.estado, null);
  assert.equal(r.registros.length, 1);
  assert.deepEqual(r.registros[0][1], {
    objetivo: 'api',
    fallos: ['respondió 503', 'respondió 503', 'respondió 503'],
  });
});

test('una caída real se avisa una vez, tras más de un minuto de intentos', async (t) => {
  const r = await revisar(t, [false, false, false, false]);
  assert.equal(r.intentos, 4);
  assert.deepEqual(r.esperas, [25_000, 25_000, 25_000]);
  assert.equal(r.avisos.length, 1);
  assert.equal(r.avisos[0].title, 'La API está caída');
  assert.equal(r.estado.avisado, true);
});

test('al volver después de una caída avisa y borra el estado', async (t) => {
  const desde = Date.now() - 10 * 60_000;
  const r = await revisar(t, [true], { desde, aviso: desde, avisado: true });
  assert.equal(r.avisos.length, 1);
  assert.equal(r.avisos[0].title, 'La API volvió');
  assert.equal(r.estado, null);
});
