'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const express = require('express');
const { crearCanal } = require('../src/modules/social-bot/social.live');
const { nombrePerfil, pagina, cursorValido } = require('../src/modules/social-bot/social.inbox');
const { extraerEventos } = require('../src/modules/social-bot/social.meta');
const { crearWorker } = require('../src/modules/social-bot/social.worker');
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('paginación ordenada incluso con fechas iguales, 1044 contactos y dos consultas acotadas', async () => {
  const datos = Array.from({ length: 1044 }, (_, i) => ({ id: id(1044 - i), ultimoMensajeAt: new Date('2026-12-14T12:00:00Z'), nombre: 'Ana', canal: 'whatsapp', clave: 'privada' }));
  let consultas = 0, sql = 0;
  const db = {
    socialConversacion: { findMany: async (args) => {
      consultas++;
      assert.equal(args.take, 51); assert.equal(args.select.trabajos, undefined); assert.equal(args.select.historial, undefined);
      assert.deepEqual(args.orderBy, [{ ultimoMensajeAt: 'desc' }, { id: 'desc' }]);
      const cursor = args.where.AND?.[0].OR[1].id.lt;
      return datos.filter((c) => !cursor || c.id < cursor).slice(0, args.take);
    } },
    $queryRaw: async (query) => {
      sql++; assert.ok(query.values.length <= 50); assert.match(query.sql, /LEFT\(t.texto, 240\)/);
      assert.doesNotMatch(query.sql, /SELECT \*/);
      return query.values.map((conversacionId) => ({ conversacionId, autor: 'CLIENTE', texto: 'Hola', respuesta: 'Te ayudo', estado: 'ENVIADO' }));
    },
  };
  const todos = [];
  let antes;
  do {
    const p = await pagina(db, { canal: 'whatsapp', limite: 50, antes }, { id: true, ultimoMensajeAt: true });
    assert.ok(p.items.length <= 50); assert.ok(p.items.every((c) => !c.clave));
    assert.equal(p.items[0].ultimo.autor, 'BOT'); assert.equal(p.items[0].ultimo.envio, 'ENVIADO');
    todos.push(...p.items.map((c) => c.id)); antes = p.siguiente;
  } while (antes);
  assert.equal(todos.length, 1044); assert.equal(new Set(todos).size, 1044);
  assert.equal(consultas, 21); assert.equal(sql, 21);
});

test('cursor inválido se rechaza y filtros se aplican en la consulta paginada', async () => {
  for (const c of ['x', Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify({ id: id(1), fecha: 'x' })).toString('base64url')]) assert.equal(cursorValido(c), false);
  await pagina({ socialConversacion: { findMany: async ({ where }) => {
    assert.equal(where.canal, 'whatsapp'); assert.equal(where.humano, true);
    assert.deepEqual(where.OR, [{ nombre: { contains: 'María' } }, { contacto: { contains: 'María' } }]); return [];
  } } }, { limite: 50, canal: 'whatsapp', humano: 'true', busqueda: 'María' }, { id: true });
});

function respuesta() {
  const res = new EventEmitter(); res.frames = []; res.headers = {};
  res.set = (headers) => Object.assign(res.headers, headers);
  res.flushHeaders = () => {};
  res.write = (data) => { res.frames.push(data); return true; };
  res.end = () => { if (!res.cerrada) { res.cerrada = true; res.emit('close'); } };
  return res;
}
test('SSE anuncia entradas, eco, bot y equipo confirmados desde otro proceso; deduplica y libera conexiones', async (t) => {
  let trabajos = [], conversaciones = [], momento = new Date();
  const db = { socialConversacion: { findMany: async () => conversaciones }, socialTrabajo: { findMany: async () => trabajos } };
  const canal = crearCanal({ db, logger: { warn() {} }, ahora: () => momento, intervaloMs: 60000 });
  const res = respuesta(); t.after(() => res.end()); canal.conectar({}, res);
  assert.equal(res.headers['X-Accel-Buffering'], 'no'); assert.match(res.headers['Cache-Control'], /no-cache/);
  assert.match(res.frames[0], /conectado/);
  for (const [i, autor] of ['CLIENTE', 'ADMIN', 'BOT', 'ADMIN'].entries()) {
    trabajos = [{ id: id(i + 1), conversacionId: id(8), estado: 'ENVIADO', autor, updatedAt: momento }];
    await canal.comprobar(); assert.match(res.frames.at(-1), new RegExp(id(8)));
    const cantidad = res.frames.length; await canal.comprobar(); assert.equal(res.frames.length, cantidad);
    momento = new Date(momento.getTime() + 1000);
  }
  conversaciones = [{ id: id(9), updatedAt: momento, nombre: 'Nuevo nombre' }];
  await canal.comprobar(); assert.match(res.frames.at(-1), new RegExp(id(9)));
  res.end(); await canal.comprobar(); assert.equal(res.cerrada, true);
});
test('SSE envía latidos, limita la vida autenticada y cierra ante fallos de BD o clientes lentos', async (t) => {
  const opciones = { db: { socialConversacion: { findMany: async () => [] }, socialTrabajo: { findMany: async () => [] } }, logger: { warn() {} }, intervaloMs: 60000, latidoMs: 10, vidaMs: 50 };
  const canal = crearCanal(opciones), res = respuesta(); t.after(() => res.end()); canal.conectar({}, res);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(res.frames.some((f) => f.startsWith(': latido'))); assert.equal(res.cerrada, true);
  const falla = crearCanal({ ...opciones, db: { socialConversacion: { findMany: async () => { throw new Error('caída'); } }, socialTrabajo: { findMany: async () => [] } } });
  const caida = respuesta(); t.after(() => caida.end()); falla.conectar({}, caida); await falla.comprobar(); assert.equal(caida.cerrada, true);
});

test('la ruta SSE hereda Bearer y ADMIN, sin acceso para usuario o administrador de país', async (t) => {
  const filename = path.resolve(__dirname, '../src/modules/social-bot/social.admin.js'), localRequire = createRequire(filename), module = { exports: {} };
  const db = {};
  const mocks = {
    '../../lib/prisma': db, '../../config/env': {}, './social.service': {},
    '../../middlewares/authenticate': (req, res, next) => req.get('authorization') ? (req.user = { role: req.get('authorization').slice(7) }, next()) : res.sendStatus(401),
    '../../middlewares/authorize': () => (req, res, next) => req.user.role === 'ADMIN' ? next() : res.sendStatus(403),
    './social.live': { crearCanal: () => ({ conectar: (_req, res) => res.type('text/event-stream').send('event: conectado\ndata: {}\n\n') }) },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, Buffer, Date, require: (n) => Object.hasOwn(mocks, n) ? mocks[n] : localRequire(n) });
  const app = express(); app.use(module.exports);
  const servidor = app.listen(0, '127.0.0.1'); await new Promise((r) => servidor.once('listening', r));
  t.after(() => { servidor.closeAllConnections(); servidor.close(); });
  for (const [rol, codigo] of [[null, 401], ['USER', 403], ['ADMIN_PAIS', 403], ['ADMIN', 200]]) {
    const res = await fetch(`http://127.0.0.1:${servidor.address().port}/eventos`, { headers: rol ? { Authorization: `Bearer ${rol}` } : {} });
    assert.equal(res.status, codigo);
  }
});

test('WhatsApp conserva profile.name y username; descarta nombres inválidos y los nombres de ecos', () => {
  assert.equal(nombrePerfil(' . 😊 - '), ''); assert.equal(nombrePerfil('12345'), ''); assert.equal(nombrePerfil(' María Ñahui '), 'María Ñahui');
  const body = (eco, nombre, username) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: eco ? 'smb_message_echoes' : 'messages', value: {
    metadata: { phone_number_id: 'wa' }, contacts: [{ wa_id: '51983797111', profile: { name: nombre, username } }],
    [eco ? 'message_echoes' : 'messages']: [{ id: 'm1', from: '51983797111', to: '51983797111', type: 'text', text: { body: 'Hola' }, timestamp: '1797253200' }],
  } }] }] });
  assert.equal(extraerEventos(body(false, 'Ana'), { whatsappPhoneNumberId: 'wa' })[0].nombre, 'Ana');
  assert.equal(extraerEventos(body(false, '.', 'BRENISSA'), { whatsappPhoneNumberId: 'wa' })[0].nombre, '@BRENISSA');
  assert.equal(extraerEventos(body(true, 'Nombre del negocio'), { whatsappPhoneNumberId: 'wa' })[0].nombre, '');
});

test('un nuevo perfil actualiza la conversación; un eco o signo no pisa el nombre del cliente', async () => {
  let c = { id: id(1), humano: true, historial: [], nombre: 'Ana', noLeidos: 0, revision: 0 };
  const db = { socialConversacion: {
    upsert: async () => ({ ...c }), update: async ({ data }) => { c = { ...c, ...data }; return { ...c }; },
  }, socialTrabajo: { findUnique: async () => null, findFirst: async () => null, create: async () => ({}) }, $transaction: async (f) => f(db) };
  const worker = crearWorker({ db, engine: {}, transport: {}, config: () => ({}) });
  const e = { canal: 'whatsapp', cuenta: 'wa', contacto: '51983797111', evento: 'm1', texto: 'Hola', tipo: 'privado', timestamp: new Date().toISOString() };
  await worker.recibir([{ ...e, nombre: 'María' }]); assert.equal(c.nombre, 'María');
  await worker.recibir([{ ...e, evento: 'm2', eco: true, nombre: 'Negocio' }]); assert.equal(c.nombre, 'María');
  await worker.recibir([{ ...e, evento: 'm3', nombre: '.' }]); assert.equal(c.nombre, 'María');
});

async function panel(t, estado) {
  const c = { id: id(1), canal: 'whatsapp', cuenta: 'wa', contacto: '51983797111', historial: [], humano: true, revision: 4, noLeidos: 5, ultimoDelClienteAt: new Date() };
  const trabajos = estado ? [{ id: id(2), conversacionId: c.id, autor: 'ADMIN', texto: 'Hola', revision: 4, estado, evento: { tipo: 'privado', timestamp: new Date().toISOString() } }] : [];
  const db = {
    socialConversacion: { findUnique: async () => c, updateMany: async ({ where, data }) => {
      if (where.humano === false && c.humano) return { count: 0 };
      Object.assign(c, data); return { count: 1 };
    }, update: async ({ data }) => { Object.assign(c, data); return c; } },
    socialTrabajo: {
      findFirst: async ({ where }) => trabajos.find((t) => t.id === where.id && t.conversacionId === where.conversacionId && t.autor === where.autor),
      create: async ({ data }) => { trabajos.push({ estado: 'PENDIENTE', ...data }); return data; },
      updateMany: async ({ where, data }) => { const t = trabajos.find((j) => j.id === where.id && j.estado === where.estado); if (!t) return { count: 0 }; Object.assign(t, data); return { count: 1 }; },
    },
    $transaction: async (fn) => fn(db),
  };
  const filename = path.resolve(__dirname, '../src/modules/social-bot/social.admin.js'), localRequire = createRequire(filename), module = { exports: {} };
  const mocks = { '../../lib/prisma': db, '../../config/env': { SOCIAL_META_ENABLED: true }, './social.service': { hash: (...a) => a.join('-') },
    '../../middlewares/authenticate': (_req, _res, next) => next(), '../../middlewares/authorize': () => (_req, _res, next) => next(),
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, Buffer, Date, require: (n) => Object.hasOwn(mocks, n) ? mocks[n] : localRequire(n) });
  const app = express(); app.use(express.json()); app.use(module.exports); app.use((e, _req, res, _next) => res.status(e.statusCode || 500).json({ error: e.message }));
  const servidor = app.listen(0, '127.0.0.1'); await new Promise((r) => servidor.once('listening', r));
  t.after(() => { servidor.closeAllConnections(); servidor.close(); });
  const enviar = async () => {
    const respuesta = await fetch(`http://127.0.0.1:${servidor.address().port}/conversaciones/${c.id}/responder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texto: 'Hola', clienteId: id(2) }) });
    return { status: respuesta.status, body: await respuesta.json() };
  };
  const resumen = async () => {
    const r = await fetch(`http://127.0.0.1:${servidor.address().port}/conversaciones/${c.id}/resumen`);
    return { status: r.status, body: await r.json() };
  };
  return { c, trabajos, enviar, resumen };
}

test('actualizar el resumen de una fila paginada conserva los no leídos', async (t) => {
  const p = await panel(t); const r = await p.resumen();
  assert.equal(r.status, 200); assert.equal(r.body.data.id, id(1));
  assert.equal(p.c.noLeidos, 5); assert.equal(r.body.data.noLeidos, 5);
  assert.equal(r.body.data.clave, undefined);
});

test('repetir una petición de envío con el ID optimista guarda un único trabajo y devuelve el mismo ID', async (t) => {
  const p = await panel(t);
  const a = await p.enviar(), b = await p.enviar();
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(a.body.data.id, id(2)); assert.equal(b.body.data.id, id(2)); assert.equal(p.trabajos.length, 1);
});
test('solo un ERROR inequívoco del equipo se reencola; INCIERTO y ENVIADO nunca se repiten', async (t) => {
  for (const estado of ['ERROR', 'INCIERTO', 'ENVIADO', 'PENDIENTE']) {
    const p = await panel(t, estado); const r = await p.enviar();
    assert.equal(r.status, 200); assert.equal(p.trabajos.length, 1);
    assert.equal(p.trabajos[0].estado, estado === 'ERROR' ? 'PENDIENTE' : estado);
  }
});
test('reintentar respeta la ventana privada y la caducidad de los comentarios', async (t) => {
  const p = await panel(t, 'ERROR'); p.c.ultimoDelClienteAt = new Date(0);
  assert.equal((await p.enviar()).status, 409); assert.equal(p.trabajos[0].estado, 'ERROR');
  p.trabajos[0].evento = { tipo: 'respuesta_privada', timestamp: new Date(0).toISOString() };
  assert.equal((await p.enviar()).status, 409);
  p.trabajos[0].evento.timestamp = new Date().toISOString();
  assert.equal((await p.enviar()).status, 200); assert.equal(p.trabajos[0].estado, 'PENDIENTE');
});
