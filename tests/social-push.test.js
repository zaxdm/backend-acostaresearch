'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const file = path.resolve(__dirname, '../src/modules/social-bot/social.push.js');
const localRequire = createRequire(file);
function cargarPush({ db = {}, request, warn = () => {} } = {}) {
  const modulePush = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: modulePush, exports: modulePush.exports, Date,
    process: { env: { SOCIAL_FCM_PROJECT_ID: 'test-project' } },
    require: (id) => {
      if (id === '../../lib/prisma') return db;
      if (id === '../../config/logger') return { warn };
      if (id === 'google-auth-library' && request) return {
        GoogleAuth: class { async getClient() { return { request }; } },
      };
      return localRequire(id);
    },
  });
  return modulePush.exports;
}
const { crearPush, contenidoDe } = cargarPush();
const now = new Date('2026-11-14T20:00:00Z');
function setup({ authorized = true, failure, active = true, age = 0,
  conversacion = { canal: 'instagram', contacto: 'PE.1349', nombre: 'Lucía' },
  trabajo = { texto: 'Hola, quiero información' }, lecturaFalla } = {}) {
  const avisos = [{ clave: 'event1', conversacionId: 'c1', canal: 'instagram',
    intentos: 0, createdAt: new Date(now - age), proximoAt: now }];
  const devices = [{ tokenHash: 'hash1', token: 'token1', userId: 'admin1', familyId: 'family1', sessionVersion: 2 }];
  const sent = [], conditions = [], enqueued = [], lecturas = [];
  const db = {
    socialConversacion: { async findUnique(query) {
      lecturas.push({ tabla: 'conversacion', ...query });
      if (lecturaFalla === 'conversacion') throw new Error('fallo de lectura');
      return conversacion;
    } },
    socialTrabajo: { async findUnique(query) {
      lecturas.push({ tabla: 'trabajo', ...query });
      if (lecturaFalla === 'trabajo') throw new Error('fallo de lectura');
      return trabajo;
    } },
    socialAviso: {
      async create({ data }) { enqueued.push(data); },
      async findMany() { return avisos.filter((a) => a.proximoAt <= now); },
      async deleteMany({ where }) { const i = avisos.findIndex((a) => a.clave === where.clave); if (i >= 0) avisos.splice(i, 1); },
      async update({ data }) { avisos[0].intentos++; avisos[0].proximoAt = data.proximoAt; },
    },
    socialDispositivo: {
      async findMany() { return [...devices]; },
      async deleteMany() { devices.length = 0; },
    },
    refreshToken: { async findFirst({ where }) { conditions.push(where); return authorized ? { id: 'session1' } : null; } },
  };
  const push = crearPush({ db, activo: () => active, ahora: () => now,
    enviar: async (token, aviso, contenido) => { sent.push({ token, id: aviso.conversacionId, contenido }); if (failure) throw failure; } });
  return { push, db, avisos, devices, sent, conditions, enqueued, lecturas };
}

test('el envío exige familia vigente, mismo usuario, versión y rol ADMIN activo', async () => {
  const s = setup(); await s.push.pasar();
  assert.equal(s.sent.length, 1);
  assert.equal(s.conditions[0].familyId, 'family1');
  assert.equal(s.conditions[0].userId, 'admin1');
  assert.equal(s.conditions[0].revokedAt, null);
  assert.equal(s.conditions[0].sessionVersion, 2);
  assert.equal(s.conditions[0].user.role, 'ADMIN');
  assert.equal(s.conditions[0].user.status, 'ACTIVE');
  assert.equal(s.conditions[0].expiresAt.gt, now);
  assert.equal(s.avisos.length, 0);
});

test('una sesión cerrada, caducada o sin permisos no recibe avisos y elimina su dispositivo', async () => {
  const s = setup({ authorized: false }); await s.push.pasar();
  assert.equal(s.sent.length, 0); assert.equal(s.devices.length, 0);
});

test('un token FCM dado de baja se elimina sin reintento', async () => {
  const s = setup({ failure: { tokenInvalido: true } }); await s.push.pasar();
  assert.equal(s.devices.length, 0); assert.equal(s.avisos.length, 0);
});

test('un fallo temporal conserva el dispositivo y programa reintento persistente', async () => {
  const s = setup({ failure: new Error('timeout') }); await s.push.pasar();
  assert.equal(s.devices.length, 1); assert.equal(s.avisos.length, 1);
  assert.equal(s.avisos[0].intentos, 1);
  assert.ok(s.avisos[0].proximoAt > now);
});

test('Firebase sin configurar no consulta las tablas ni envía avisos', async () => {
  const s = setup({ active: false }); await s.push.pasar();
  await s.push.encolar(s.db, { id: 'c1', canal: 'instagram' }, { eco: false }, 'new');
  assert.equal(s.sent.length, 0); assert.equal(s.conditions.length, 0); assert.equal(s.enqueued.length, 0);
});

test('los ecos del equipo no generan avisos; mensajes entrantes se encolan en la transacción recibida', async () => {
  const s = setup();
  await s.push.encolar(s.db, { id: 'c1', canal: 'instagram' }, { eco: true }, 'echo');
  await s.push.encolar(s.db, { id: 'c1', canal: 'instagram' }, { eco: false }, 'new');
  assert.equal(s.enqueued.length, 1); assert.equal(s.enqueued[0].clave, 'new');
  assert.equal(s.enqueued[0].conversacionId, 'c1');
});

test('un aviso antiguo se descarta sin notificar', async () => {
  const s = setup({ age: 3600001 }); await s.push.pasar();
  assert.equal(s.sent.length, 0); assert.equal(s.avisos.length, 0);
});

test('WhatsApp muestra el número de Perú y Ecuador antes que el nombre', () => {
  for (const [contacto, title] of [['51923095940', '+51 923 095 940'], ['593991234567', '+593 99 123 4567'],
    ['99812345678', '+998 123 456 78'], ['5112345678', '+511 234 567 8']]) {
    const contenido = contenidoDe({ canal: 'whatsapp' }, { canal: 'whatsapp', contacto, nombre: 'Lucía' }, { texto: 'Hola' });
    assert.equal(contenido.title, title);
    assert.equal(contenido.body, 'Hola');
  }
});

test('un contacto PE.1349 usa el nombre con letras Unicode sin convertirlo en teléfono', () => {
  for (const canal of ['whatsapp', 'facebook', 'instagram']) {
    assert.equal(contenidoDe({ canal }, { canal, contacto: 'PE.1349', nombre: '  李 Lucía  ' }, { texto: 'Hola' }).title, '李 Lucía');
  }
});

test('comentarios y perfiles sin nombre usan el canal sin exponer identificadores', () => {
  for (const [canal, nombreCanal] of [['whatsapp', 'WhatsApp'], ['facebook', 'Facebook'], ['instagram', 'Instagram']]) {
    assert.equal(contenidoDe({ canal }, { canal, contacto: 'PE.1349', nombre: '🤓 123' }, { texto: '' }).title, `Usuario de ${nombreCanal}`);
    if (canal !== 'whatsapp') {
      assert.equal(contenidoDe({ canal }, { canal, contacto: 'comentario.123', nombre: '.' }, { texto: '' }).title, `Comentario en ${nombreCanal}`);
      assert.equal(contenidoDe({ canal }, { canal, contacto: '123456789', nombre: '' }, { texto: '' }).title, `Usuario de ${nombreCanal}`);
    }
  }
});

test('el cuerpo colapsa espacios y saltos, reconoce adjuntos y texto vacío', () => {
  const c = { canal: 'whatsapp', contacto: 'PE.1349', nombre: 'Lucía' };
  for (const [texto, esperado] of [['  Hola\n\t quiero   información  ', 'Hola quiero información'],
    [' (Adjunto no procesado)\n', '📎 Archivo'], ['', 'Nuevo mensaje'], [' \n\t ', 'Nuevo mensaje']]) {
    assert.equal(contenidoDe({}, c, { texto }).body, esperado);
  }
});

test('el cuerpo tiene como máximo 200 caracteres con puntos suspensivos sin partir emojis', () => {
  const c = { canal: 'whatsapp' };
  assert.equal(contenidoDe({}, c, { texto: 'a'.repeat(200) }).body, 'a'.repeat(200));
  assert.equal(contenidoDe({}, c, { texto: 'a'.repeat(201) }).body, 'a'.repeat(199) + '…');
  for (const emoji of ['😀', '👩🏽‍💻', '🇵🇪', '❤️']) {
    const body = contenidoDe({}, c, { texto: 'a'.repeat(198) + emoji + ' texto' }).body;
    assert.equal(body, 'a'.repeat(198) + '…');
    assert.ok(body.length <= 200);
    assert.equal(contenidoDe({}, c, { texto: emoji + 'a'.repeat(210) }).body.startsWith(emoji), true);
  }
});

test('si falta la conversación o el trabajo conserva exactamente el aviso genérico', () => {
  for (const [canal, etiqueta] of [['whatsapp', 'WhatsApp'], ['facebook', 'Facebook'], ['instagram', 'Instagram'], ['otro', 'redes']]) {
    for (const [c, t] of [[null, { texto: 'Hola' }], [{ nombre: 'Lucía' }, null], [null, null]]) {
      const contenido = contenidoDe({ canal }, c, t);
      assert.equal(contenido.title, `Nuevo mensaje en ${etiqueta}`);
      assert.equal(contenido.body, 'Toca para abrir Atención en redes.');
    }
  }
});

test('consulta una vez por aviso y comparte el contenido entre varios dispositivos', async () => {
  const s = setup();
  s.devices.push({ ...s.devices[0], token: 'token2', tokenHash: 'hash2' });
  await s.push.pasar();
  assert.equal(s.lecturas.length, 2);
  assert.equal(s.lecturas[0].where.id, 'c1');
  assert.equal(JSON.stringify(s.lecturas[0].select), JSON.stringify({ canal: true, contacto: true, nombre: true }));
  assert.equal(s.lecturas[1].where.clave, 'event1');
  assert.equal(JSON.stringify(s.lecturas[1].select), JSON.stringify({ texto: true }));
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[0].contenido.title, 'Lucía');
  assert.equal(s.sent[0].contenido.body, 'Hola, quiero información');
  assert.equal(s.sent[0].contenido, s.sent[1].contenido);
});

test('sin dispositivos válidos o con avisos caducados no lee contenido', async () => {
  for (const opciones of [{ authorized: false }, { age: 3600001 }, { active: false }]) {
    const s = setup(opciones); await s.push.pasar();
    assert.equal(s.lecturas.length, 0);
  }
  const s = setup(); s.devices.length = 0;
  await s.push.pasar();
  assert.equal(s.lecturas.length, 0);
});

test('el fallo de cualquiera de las lecturas envía el genérico a todos y continúa con otros avisos', async () => {
  for (const lecturaFalla of ['conversacion', 'trabajo']) {
    const s = setup({ lecturaFalla });
    s.devices.push({ ...s.devices[0], token: 'token2', tokenHash: 'hash2' });
    s.avisos.push({ ...s.avisos[0], clave: 'event2' });
    await s.push.pasar();
    assert.equal(s.sent.length, 4);
    for (const { contenido } of s.sent) {
      assert.equal(contenido.title, 'Nuevo mensaje en Instagram');
      assert.equal(contenido.body, 'Toca para abrir Atención en redes.');
    }
    assert.equal(s.avisos.length, 0);
  }
});

test('Firebase recibe el contenido y agrupa por conversación conservando las opciones de entrega', async () => {
  const s = setup();
  s.avisos[0].createdAt = new Date();
  const requests = [];
  const push = cargarPush({ db: s.db, request: async (request) => { requests.push(request); } });
  await push.pasar();
  assert.equal(requests.length, 1);
  const r = requests[0], m = r.data.message;
  assert.equal(r.method, 'POST'); assert.equal(r.timeout, 10000); assert.equal(r.retry, false);
  assert.equal(m.token, 'token1');
  assert.equal(m.notification.title, 'Lucía');
  assert.equal(m.notification.body, 'Hola, quiero información');
  assert.equal(m.data.conversacionId, 'c1');
  assert.equal(m.android.priority, 'high'); assert.equal(m.android.ttl, '3600s');
  assert.equal(m.android.notification.tag, 'c1');
  assert.equal(m.android.notification.sound, 'default');
  assert.equal(m.android.notification.visibility, 'PRIVATE');
});

test('el registro de un fallo de lectura no contiene datos del cliente', async () => {
  const s = setup(); s.avisos[0].createdAt = new Date();
  s.db.socialTrabajo.findUnique = async () => { throw new Error('51923095940 mensaje privado'); };
  const logs = [], requests = [];
  await cargarPush({ db: s.db, request: async (r) => { requests.push(r); }, warn: (...args) => logs.push(args) }).pasar();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].data.message.notification.body, 'Toca para abrir Atención en redes.');
  assert.equal(logs.length, 1);
  assert.equal(JSON.stringify(logs).includes('51923095940'), false);
  assert.equal(JSON.stringify(logs).includes('mensaje privado'), false);
});
