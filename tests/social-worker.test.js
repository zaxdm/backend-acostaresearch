'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { crearWorker } = require('../src/modules/social-bot/social.worker');
const { limitarTexto } = require('../src/modules/social-bot/social.worker');

const NOW = new Date('2026-11-14T15:00:00Z');
const copy = (value) => structuredClone(value);

test('acorta UTF-8 sin cortar caracteres ni perder el enlace de compra', () => {
  const enlace = 'https://acosta.example/planes';
  const texto = limitarTexto('😊á'.repeat(600) + '\n' + enlace, 'instagram');
  assert.ok(Buffer.byteLength(texto, 'utf8') <= 1000);
  assert.ok(texto.endsWith(enlace));
  assert.ok(!texto.includes('\uFFFD'));
});

// Simula las operaciones de persistencia, no la lógica del worker. Cada lectura
// devuelve una copia para representar correctamente una intervención concurrente.
function coincide(registro, where = {}) {
  return Object.entries(where).every(([key, wanted]) => {
    if (key === 'OR') return wanted.some((branch) => coincide(registro, branch));
    if (key === 'AND') return wanted.every((branch) => coincide(registro, branch));
    const value = registro[key];
    if (wanted instanceof Date) return value instanceof Date && value.getTime() === wanted.getTime();
    if (wanted && typeof wanted === 'object') {
      return Object.entries(wanted).every(([op, bound]) => {
        if (op === 'in') return bound.includes(value);
        if (op === 'not') return value !== bound;
        if (op === 'lt') return value !== null && value < bound;
        if (op === 'lte') return value !== null && value <= bound;
        if (op === 'gt') return value !== null && value > bound;
        throw new Error(`Operador de prueba no previsto: ${op}`);
      });
    }
    return value === wanted;
  });
}
function aplicar(registro, data) {
  for (const [key, value] of Object.entries(data)) {
    registro[key] = value && typeof value === 'object' && 'increment' in value
      ? (registro[key] || 0) + value.increment : copy(value);
  }
}
function preparar({ enviar, pensar, generar, clienteAt = NOW, humano = false, motorReal = false, esperaMs = 20000, transcripciones = null } = {}) {
  let reloj = new Date(NOW);
  const conversaciones = [{
    id: 'c1', clave: 'contacto', canal: 'instagram', cuenta: 'ig1', contacto: 'persona1',
    nombre: '', historial: [], humano, noLeidos: 0, revision: 0,
    ultimoDelClienteAt: clienteAt, queueLease: 'lease1', queueUntil: new Date(NOW.getTime() + 60000),
  }];
  const trabajos = [];
  const tabla = (datos, idPrefix) => ({
    async findUnique({ where }) { return copy(datos.find((r) => coincide(r, where)) || null); },
    async findFirst({ where }) { return copy(datos.find((r) => coincide(r, where)) || null); },
    async findMany({ where, orderBy = [], take } = {}) {
      const orden = Array.isArray(orderBy) ? orderBy : [orderBy];
      const filas = datos.filter((r) => coincide(r, where)).sort((a, b) => {
        for (const o of orden) for (const [k, direccion] of Object.entries(o)) {
          if (a[k] < b[k]) return direccion === 'asc' ? -1 : 1;
          if (a[k] > b[k]) return direccion === 'asc' ? 1 : -1;
        }
        return 0;
      });
      return copy(take === undefined ? filas : filas.slice(0, take));
    },
    async upsert({ where, create, update }) {
      let row = datos.find((r) => coincide(r, where));
      if (!row) { row = { id: `${idPrefix}${datos.length + 1}`, humano: false, revision: 0, noLeidos: 0, ultimoDelClienteAt: null, queueLease: null, queueUntil: null, lease: null, busyUntil: null, ...copy(create) }; datos.push(row); }
      else aplicar(row, update);
      return copy(row);
    },
    async create({ data }) {
      const row = { id: `${idPrefix}${datos.length + 1}`, intentos: 0, respuesta: null, proximoAt: new Date(reloj), createdAt: new Date(reloj), ...copy(data) };
      datos.push(row); return copy(row);
    },
    async update({ where, data }) {
      const row = datos.find((r) => coincide(r, where));
      if (!row) throw new Error('Registro no encontrado');
      aplicar(row, data); return copy(row);
    },
    async updateMany({ where, data }) {
      const matches = datos.filter((r) => coincide(r, where));
      matches.forEach((r) => aplicar(r, data)); return { count: matches.length };
    },
  });
  const db = { socialConversacion: tabla(conversaciones, 'c'), socialTrabajo: tabla(trabajos, 't'), socialEvento: tabla([], 'e'), socialContactoGuardado: { findUnique: async () => null }, tutorial: { findMany: async () => [] } };
  db.$transaction = (fn) => fn(db);
  let envios = 0; let pensamientos = 0;
  const pedidos = [];
  let motor;
  if (motorReal) {
    const filename = path.resolve(__dirname, '../src/modules/social-bot/social.service.js');
    const localRequire = require('node:module').createRequire(filename);
    const module = { exports: {} };
    const mocks = {
      '../../config/env': { SOCIAL_BOT_ENABLED: true, SOCIAL_BOT_API_KEY: 'test', SOCIAL_BOT_MAX_DIARIO: 500, APP_URL: 'https://example.com' },
      '../../lib/prisma': db,
      '../../lib/gemini': { generarConRespaldo: async (pedido) => { pedidos.push(copy(pedido)); return generar ? generar(pedido) : { texto: 'Respuesta de prueba' }; } },
      '../licensing/license.service': {},
      '../asistente/asistente.service': { preciosVigentes: async () => ({ planes: [] }) },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, require: (id) => mocks[id] ?? localRequire(id), Date });
    motor = module.exports;
  }
  const worker = crearWorker({
    db, config: () => ({ token: 'falso' }), ahora: () => new Date(reloj), esperaMs, transcripciones,
    transport: { async enviar(e, texto) { envios++; return enviar ? enviar(e, texto) : 'meta1'; } },
    engine: { async atender(e) { pensamientos++; return motor ? motor.atender(e) : pensar ? pensar(e, conversaciones[0]) : { texto: 'Respuesta de prueba' }; } },
  });
  const evento = { canal: 'instagram', cuenta: 'ig1', contacto: 'persona1', evento: 'mid1', tipo: 'privado', texto: 'Hola', timestamp: NOW.toISOString(), eco: false };
  const trabajo = { id: 't1', clave: 'evento1', conversacionId: 'c1', autor: 'CLIENTE', evento, texto: 'Hola', respuesta: null, estado: 'PROCESANDO', intentos: 0, revision: 0, createdAt: NOW, proximoAt: NOW };
  trabajos.push(trabajo);
  return { worker, conversaciones, trabajos, evento, trabajo, db, pedidos, avanzar: (ms) => { reloj = new Date(reloj.getTime() + ms); }, envios: () => envios, pensamientos: () => pensamientos,
    lock: () => ({ lease: 'lease1', c: copy(conversaciones[0]) }) };
}

test('rechazo temporal inequívoco de Meta conserva respuesta y programa reintento', async () => {
  const p = preparar({ enviar: () => { throw Object.assign(new Error('429'), { ambiguo: false, permanente: false }); } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'LISTO');
  assert.equal(p.trabajo.respuesta, 'Respuesta de prueba');
  assert.equal(p.trabajo.proximoAt.getTime(), NOW.getTime() + 30000);
  assert.equal(p.conversaciones[0].humano, false);
  assert.equal(p.envios(), 1);
});

test('timeout tras iniciar el envío queda incierto y pasa al equipo sin reintento automático', async () => {
  const p = preparar({ enviar: () => { throw Object.assign(new Error('timeout'), { ambiguo: true }); } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'INCIERTO');
  assert.equal(p.conversaciones[0].humano, true);
  await p.worker.pasar();
  assert.equal(p.envios(), 1);
});

test('rechazo permanente de permisos no reintenta ni declara un envío confirmado', async () => {
  const p = preparar({ enviar: () => { throw Object.assign(new Error('403'), { ambiguo: false, permanente: true }); } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'ERROR');
  assert.equal(p.conversaciones[0].humano, true);
  assert.equal(p.envios(), 1);
});

test('una persona que interviene durante la generación invalida el texto preparado', async () => {
  const p = preparar({ pensar: (_e, c) => { c.humano = true; c.revision++; return { texto: 'No debe enviarse' }; } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'IGNORADO');
  assert.equal(p.envios(), 0);
});

test('la ventana privada vencida no llama al modelo ni envía una respuesta libre', async () => {
  const p = preparar({ clienteAt: new Date(NOW.getTime() - 86400000) });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'HUMANO');
  assert.equal(p.pensamientos(), 0);
  assert.equal(p.envios(), 0);
});

test('con el bot apagado el mensaje queda visible para atención humana', async () => {
  const p = preparar({ pensar: () => ({ texto: '', humano: false, estado: 'apagado' }) });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'HUMANO');
  assert.equal(p.conversaciones[0].humano, true);
  assert.equal(p.envios(), 0);
});

test('una prueba vencida durante la cola no se entrega como si siguiera disponible', async () => {
  const p = preparar({ pensar: () => ({ texto: 'Prueba: https://acosta.example/prueba/abc' }) });
  p.db.socialPrueba = { findUnique: async () => ({ expiresAt: new Date(0) }) };
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'HUMANO');
  assert.equal(p.conversaciones[0].humano, true);
  assert.equal(p.envios(), 0);
});

test('recibir un comentario no abre la ventana de mensajes privados', async () => {
  const p = preparar({ clienteAt: null });
  p.trabajos.length = 0;
  await p.worker.recibir([{ ...p.evento, tipo: 'comentario', comentarioId: 'comment1' }]);
  const c = p.conversaciones.find((r) => r.contacto === 'persona1' && r.clave !== 'contacto');
  assert.equal(c.ultimoDelClienteAt, null);
  assert.equal(p.trabajos[0].evento.tipo, 'comentario');
  assert.equal(c.noLeidos, 1);
});

test('recuperar un proceso caído durante envío lo marca incierto y no lo vuelve a mandar', async () => {
  const p = preparar();
  p.conversaciones[0].queueUntil = new Date(NOW.getTime() - 1000);
  p.trabajo.estado = 'ENVIANDO';
  await p.worker.recuperar();
  assert.equal(p.trabajo.estado, 'INCIERTO');
  assert.equal(p.conversaciones[0].humano, true);
  assert.equal(p.conversaciones[0].queueLease, null);
  await p.worker.pasar();
  assert.equal(p.envios(), 0);
});

test('recuperar generación interrumpida permite procesarla de nuevo sin marcar envío', async () => {
  const p = preparar();
  p.conversaciones[0].queueUntil = new Date(NOW.getTime() - 1000);
  await p.worker.recuperar();
  assert.equal(p.trabajo.estado, 'PENDIENTE');
  assert.equal(p.conversaciones[0].humano, false);
  assert.equal(p.envios(), 0);
});

test('una revisión humana nueva descarta mensajes manuales que quedaron pendientes', async () => {
  const p = preparar({ humano: true });
  p.trabajo.autor = 'ADMIN'; p.trabajo.texto = 'Mensaje anterior';
  p.conversaciones[0].revision = 1;
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'IGNORADO');
  assert.equal(p.envios(), 0);
});

test('un worker con lease sustituido no sobreescribe el estado de otro worker', async () => {
  const p = preparar({ pensar: (_e, c) => {
    c.queueLease = 'otro-worker';
    p.trabajo.estado = 'ENVIADO';
    p.trabajo.metaId = 'meta-del-worker-nuevo';
    return { texto: 'Respuesta tardía' };
  } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'ENVIADO');
  assert.equal(p.trabajo.metaId, 'meta-del-worker-nuevo');
  assert.equal(p.conversaciones[0].queueLease, 'otro-worker');
  assert.equal(p.envios(), 0);
});

test('el aviso de derivación preparado se puede reintentar aunque el motor ya pausó el bot', async () => {
  const p = preparar({ humano: true });
  p.trabajo.estado = 'LISTO';
  p.trabajo.respuesta = 'Te paso con una persona del equipo.';
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'ENVIADO');
  assert.equal(p.pensamientos(), 0);
  assert.equal(p.envios(), 1);
});

test('la respuesta privada a un comentario sale sin ventana de 24 horas y caduca a los 7 días', async () => {
  const enviados = [];
  const p = preparar({ clienteAt: null, humano: true, enviar: (e) => { enviados.push(e.tipo); return 'meta-privado'; } });
  Object.assign(p.trabajo, { autor: 'ADMIN', texto: 'Info', evento: { ...p.evento, tipo: 'respuesta_privada', comentarioId: 'c1', timestamp: new Date(NOW.getTime() - 86400000).toISOString() } });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'ENVIADO'); assert.equal(p.trabajo.metaId, 'meta-privado');
  assert.deepEqual(enviados, ['respuesta_privada']);

  const viejo = preparar({ clienteAt: null, humano: true });
  Object.assign(viejo.trabajo, { autor: 'ADMIN', texto: 'Info', evento: { ...viejo.evento, tipo: 'respuesta_privada', comentarioId: 'c1', timestamp: new Date(NOW.getTime() - 8 * 86400000).toISOString() } });
  await viejo.worker.procesar(copy(viejo.trabajo), viejo.lock());
  assert.equal(viejo.trabajo.estado, 'IGNORADO'); assert.equal(viejo.envios(), 0);
});

function comentarioDe(p, { texto = 'SKILL', previos = [] } = {}) {
  Object.assign(p.trabajo, { estado: 'PENDIENTE', texto, evento: { ...p.evento, tipo: 'comentario', comentarioId: 'k1', texto } });
  p.trabajos.push(...previos);
}

test('un comentario recibe la información por privado y un aviso público corto', async () => {
  const salidas = [];
  const p = preparar({ enviar: (e, texto) => { salidas.push({ tipo: e.tipo, texto }); return `m${salidas.length}`; }, pensar: () => ({ texto: 'Info del Humanizador 🎥' }) });
  comentarioDe(p);
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.deepEqual(salidas.map((s) => s.tipo), ['respuesta_privada', 'comentario']);
  assert.equal(salidas[0].texto, 'Info del Humanizador 🎥');
  assert.match(salidas[1].texto, /privado|directo|mensajes|interno/);
  assert.equal(p.trabajo.estado, 'ENVIADO'); assert.equal(p.trabajo.metaId, 'm1'); assert.equal(p.trabajo.error, null);
});

test('el comentario público que redacta la IA se publica y queda guardado para un reintento', async () => {
  const salidas = [];
  const p = preparar({ enviar: (e, texto) => { salidas.push(texto); return `m${salidas.length}`; }, pensar: () => ({ texto: 'Info del Humanizador 🎥', publico: '¡Gracias! Te pasamos la info del Humanizador por privado 📩' }) });
  comentarioDe(p);
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.deepEqual(salidas, ['Info del Humanizador 🎥', '¡Gracias! Te pasamos la info del Humanizador por privado 📩']);
  assert.equal(p.trabajo.evento.avisoPublico, '¡Gracias! Te pasamos la info del Humanizador por privado 📩');
});

test('si el aviso público falla, lo enviado por privado no queda incierto', async () => {
  let n = 0;
  const p = preparar({ enviar: () => { n++; if (n === 2) throw Object.assign(new Error('x'), { ambiguo: true }); return 'm1'; }, pensar: () => ({ texto: 'Info' }) });
  comentarioDe(p);
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.trabajo.estado, 'ENVIADO'); assert.equal(p.trabajo.metaId, 'm1');
  assert.match(p.trabajo.error, /aviso público/);
});

test('un segundo comentario de quien ya recibió la información solo lleva el aviso público y no gasta IA', async () => {
  const salidas = [];
  const previo = { id: 't0', conversacionId: 'c1', autor: 'CLIENTE', estado: 'ENVIADO', respuesta: 'Info', evento: { tipo: 'comentario' }, createdAt: new Date(NOW.getTime() - 1000) };
  const p = preparar({ enviar: (e) => { salidas.push(e.tipo); return 'm9'; } });
  comentarioDe(p, { previos: [previo] });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.deepEqual(salidas, ['comentario']); assert.equal(p.pensamientos(), 0);
  assert.equal(p.trabajo.estado, 'ENVIADO'); assert.equal(p.trabajo.respuesta ?? null, null);
});

test('un comentario que el bot pasa al equipo no recibe nada automático', async () => {
  const p = preparar({ pensar: () => ({ texto: 'Te paso con una persona del equipo.', humano: true }) });
  comentarioDe(p, { texto: 'Son unos estafadores' });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.envios(), 0); assert.equal(p.trabajo.estado, 'HUMANO');
});

test('tras 2 horas sin el equipo la conversación vuelve al bot y responde lo que quedó pendiente', async () => {
  const p = preparar({ humano: true });
  Object.assign(p.conversaciones[0], { humanoHasta: new Date(NOW.getTime() - 1000), revision: 4, queueLease: null, queueUntil: null });
  Object.assign(p.trabajo, { estado: 'HUMANO', revision: 4 });
  await p.worker.devolverAlBot();
  assert.equal(p.conversaciones[0].humano, false);
  assert.equal(p.conversaciones[0].humanoHasta, null);
  assert.equal(p.conversaciones[0].revision, 5);
  assert.equal(p.trabajo.estado, 'PENDIENTE'); assert.equal(p.trabajo.revision, 5);
  await p.worker.pasar();
  assert.equal(p.envios(), 1); assert.equal(p.trabajo.estado, 'ENVIADO');
});

test('no vuelve al bot antes de tiempo ni cuando fue el bot quien la derivó', async () => {
  const antes = preparar({ humano: true });
  antes.conversaciones[0].humanoHasta = new Date(NOW.getTime() + 60000);
  await antes.worker.devolverAlBot();
  assert.equal(antes.conversaciones[0].humano, true);

  const derivada = preparar({ humano: true });
  derivada.conversaciones[0].humanoHasta = null;
  await derivada.worker.devolverAlBot();
  assert.equal(derivada.conversaciones[0].humano, true);
});

test('si el último mensaje ya lo contestó el equipo, al volver al bot no se responde nada', async () => {
  const p = preparar({ humano: true });
  Object.assign(p.conversaciones[0], { humanoHasta: new Date(NOW.getTime() - 1000), queueLease: null, queueUntil: null });
  Object.assign(p.trabajo, { autor: 'ADMIN', estado: 'ENVIADO' });
  await p.worker.devolverAlBot();
  assert.equal(p.conversaciones[0].humano, false);
  assert.equal(p.trabajo.estado, 'ENVIADO');
});

test('Messenger por sondeo: la conversación nueva arranca con la respuesta privada como contexto', async () => {
  const p = preparar();
  await p.worker.recibir([{ canal: 'facebook', cuenta: 'fb1', contacto: 'psid9', evento: 'm_9', tipo: 'privado', texto: 'Haber', timestamp: NOW.toISOString(), eco: false, previo: 'El Método de Tesis te guía…' }]);
  const c = p.conversaciones.find((r) => r.contacto === 'psid9');
  assert.deepEqual(c.historial, [{ rol: 'asistente', texto: 'El Método de Tesis te guía…' }]);
  assert.equal(c.humano, false);
  assert.equal(p.trabajos.find((t) => t.conversacionId === c.id).estado, 'PENDIENTE');
});

test('Messenger por sondeo: el eco del propio envío del bot no lo pausa; el de una persona sí', async () => {
  const p = preparar();
  const e = { canal: 'facebook', cuenta: 'fb1', contacto: 'psid9', tipo: 'privado', timestamp: NOW.toISOString() };
  await p.worker.recibir([{ ...e, evento: 'm_cliente', texto: 'Hola', eco: false }]);
  const c = () => p.conversaciones.find((r) => r.contacto === 'psid9');
  Object.assign(p.trabajos.at(-1), { metaId: 'm_bot', estado: 'ENVIADO' });
  await p.worker.recibir([{ ...e, evento: 'm_bot', texto: 'Respuesta de prueba', eco: true }]);
  assert.equal(c().humano, false);
  assert.equal(p.trabajos.at(-1).estado, 'IGNORADO');
  await p.worker.recibir([{ ...e, evento: 'm_persona', texto: 'Te atiendo yo', eco: true }]);
  assert.equal(c().humano, true);
});

// Agenda del 923 (11-dic-2026): a los contactos guardados y a quien ya habló con el equipo, el bot no les responde.
function conAgenda(p, guardados = []) {
  const agenda = new Map(guardados.map((x) => [`${x.cuenta}|${x.contacto}`, x]));
  p.db.socialContactoGuardado = {
    async findUnique({ where: { cuenta_contacto: k } }) { return agenda.get(`${k.cuenta}|${k.contacto}`) || null; },
    async upsert({ create, update, where: { cuenta_contacto: k } }) { const id = `${k.cuenta}|${k.contacto}`; agenda.set(id, { ...(agenda.get(id) || create), ...update }); },
    async deleteMany({ where }) { agenda.delete(`${where.cuenta}|${where.contacto}`); },
  };
  for (const r of [p.evento, p.trabajo.evento]) Object.assign(r, { canal: 'whatsapp', cuenta: 'wa1', contacto: '51900000001' });
  return agenda;
}
test('WhatsApp: a un contacto guardado el bot no le responde y queda con el equipo', async () => {
  const p = preparar(); conAgenda(p, [{ cuenta: 'wa1', contacto: '51900000001', nombre: 'Primo' }]);
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.pensamientos(), 0); assert.equal(p.envios(), 0);
  assert.equal(p.trabajo.estado, 'HUMANO'); assert.equal(p.conversaciones[0].humano, true); assert.equal(p.conversaciones[0].humanoHasta, null);
});
test('WhatsApp: pasado el turno del equipo, a quien ya le escribimos el bot sí le responde', async () => {
  const p = preparar(); conAgenda(p);
  p.trabajos.push({ id: 't0', clave: 'eco0', conversacionId: 'c1', autor: 'ADMIN', estado: 'ENVIADO', texto: 'Hola, te escribe Benicio' });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.pensamientos(), 1); assert.equal(p.trabajo.estado, 'ENVIADO');
});
test('WhatsApp: a un número nuevo el bot sí le responde', async () => {
  const p = preparar(); conAgenda(p);
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.pensamientos(), 1); assert.equal(p.envios(), 1); assert.equal(p.trabajo.estado, 'ENVIADO');
});
test('la agenda guarda altas y borra bajas', async () => {
  const p = preparar(); const agenda = conAgenda(p);
  await p.worker.contactos([{ cuenta: 'wa1', contacto: '51911', nombre: 'Ana' }, { cuenta: 'wa1', contacto: '51922', nombre: 'Luis' }]);
  await p.worker.contactos([{ cuenta: 'wa1', contacto: '51922', nombre: '', quitar: true }]);
  assert.deepEqual([...agenda.keys()], ['wa1|51911']);
});
test('Instagram/Messenger: la agenda del 923 no se consulta fuera de WhatsApp', async () => {
  const p = preparar();
  p.trabajos.push({ id: 't0', clave: 'eco0', conversacionId: 'c1', autor: 'ADMIN', estado: 'ENVIADO', texto: 'Hola, te escribe Benicio' });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(p.pensamientos(), 1); assert.equal(p.trabajo.estado, 'ENVIADO');
});
test('el adjunto se guarda con su nombre y no como «Adjunto no procesado»', async () => {
  const p = preparar();
  await p.worker.recibir([{ ...p.evento, evento: 'mid-foto', texto: '', adjunto: '📷 Foto: mi pago' }]);
  assert.equal(p.trabajos.at(-1).texto, '📷 Foto: mi pago');
});

function paraRafagas({ canal = 'instagram', ...opciones } = {}) {
  const p = preparar({ motorReal: true, ...opciones });
  p.trabajos.length = 0; p.conversaciones.length = 0;
  p.evento.canal = canal;
  let numero = 0;
  p.recibir = (texto, extra = {}) => p.worker.recibir([{ ...p.evento, evento: `rafaga-${++numero}`, texto, ...extra }]);
  return p;
}

for (const canal of ['whatsapp', 'facebook', 'instagram']) test(`${canal}: 5 mensajes en 90 s, una respuesta al último con los 5 en el historial real de la IA`, async () => {
  const p = paraRafagas({ canal });
  const textos = ['Hola, necesito asesoría de tesis', 'Me sale 98% de IA', '¿Puede llegar a 15%?', '¿O menos?', 'Okok'];
  for (const texto of textos) {
    await p.recibir(texto);
    await p.worker.pasar();
    p.avanzar(18000);
  }
  assert.equal(p.envios(), 0);
  await p.worker.pasar(); // 90 s: el tope vence antes de los 20 s del último mensaje.
  assert.equal(p.envios(), 1); assert.equal(p.pedidos.length, 1);
  assert.deepEqual(p.pedidos[0].mensajes.map((m) => m.texto), textos);
  assert.deepEqual(p.conversaciones[0].historial.filter((m) => m.rol === 'usuario').map((m) => m.texto), textos);
  assert.equal(p.trabajos.at(-1).estado, 'ENVIADO');
  assert.equal(p.trabajos.filter((t) => t.estado === 'IGNORADO').length, 4);
  await p.worker.pasar(); assert.equal(p.envios(), 1);
});

test('mensajes separados por más de la espera reciben dos respuestas', async () => {
  const p = paraRafagas();
  await p.recibir('Necesito información'); await p.worker.pasar();
  assert.equal(p.envios(), 0);
  p.avanzar(20000); await p.worker.pasar(); assert.equal(p.envios(), 1);
  p.avanzar(1000); await p.recibir('¿Cuánto cuesta?'); await p.worker.pasar();
  assert.equal(p.envios(), 1);
  p.avanzar(20000); await p.worker.pasar(); assert.equal(p.envios(), 2);
});

test('un mensaje reinicia la espera y sobrevive a la recreación del worker', async () => {
  const p = paraRafagas();
  await p.recibir('Necesito información'); p.avanzar(19000);
  await p.recibir('¿Sobre tesis?'); p.avanzar(1000); await p.worker.pasar();
  assert.equal(p.envios(), 0);
  p.avanzar(19000);
  let enviado;
  const otro = crearWorker({ db: p.db, config: () => ({}), ahora: () => new Date(NOW.getTime() + 39000),
    engine: { atender: async (e) => { enviado = e; return { texto: 'Info' }; } }, transport: { enviar: async () => 'meta' } });
  await otro.pasar();
  assert.equal(p.trabajos.at(-1).estado, 'ENVIADO');
  assert.equal(enviado.evento, 'rafaga-2');
});

test('eco del equipo durante la espera pausa la ráfaga y conserva los mensajes del cliente', async () => {
  const p = paraRafagas();
  await p.recibir('Necesito información'); await p.worker.pasar();
  p.avanzar(5000); await p.recibir('¿Cuánto cuesta?'); await p.worker.pasar();
  p.avanzar(5000); await p.recibir('Te atiendo yo', { eco: true });
  p.avanzar(20000); await p.worker.pasar();
  assert.equal(p.envios(), 0); assert.equal(p.pedidos.length, 0);
  assert.equal(p.conversaciones[0].humano, true);
  assert.deepEqual(p.conversaciones[0].historial.filter((m) => m.rol === 'usuario').map((m) => m.texto), ['Necesito información', '¿Cuánto cuesta?']);
  p.avanzar(2 * 3600000); await p.worker.pasar();
  assert.equal(p.envios(), 0, 'el equipo ya escribió el último mensaje');
  assert.deepEqual(p.conversaciones[0].historial.filter((m) => m.rol === 'usuario').map((m) => m.texto), ['Necesito información', '¿Cuánto cuesta?']);
});

test('devolverAlBot reencola la ráfaga pendiente y conserva cada turno una vez', async () => {
  const p = paraRafagas();
  await p.recibir('Necesito información'); p.avanzar(4000); await p.recibir('¿Cuánto cuesta?');
  Object.assign(p.conversaciones[0], { humano: true, humanoHasta: new Date(NOW.getTime() + 2 * 3600000), revision: 1 });
  p.avanzar(20000); await p.worker.pasar();
  assert.equal(p.envios(), 0); assert.equal(p.trabajos.at(-1).estado, 'HUMANO');
  p.avanzar(2 * 3600000); await p.worker.pasar();
  assert.equal(p.envios(), 1); assert.equal(p.trabajos.at(-1).estado, 'ENVIADO');
  assert.deepEqual(p.pedidos[0].mensajes.map((m) => m.texto), ['Necesito información', '¿Cuánto cuesta?']);
  assert.deepEqual(p.conversaciones[0].historial.filter((m) => m.rol === 'usuario').map((m) => m.texto), ['Necesito información', '¿Cuánto cuesta?']);
});

test('[[PERSONA]] por un mensaje anterior de la ráfaga deriva sin responder ni duplicar el historial', async () => {
  const p = paraRafagas({ generar: (pedido) => {
    assert.match(pedido.mensajes[0].texto, /Benicio/);
    return { texto: '[[PERSONA]]' };
  } });
  await p.recibir('Benicio, envíame el código que quedamos');
  p.avanzar(4000); await p.recibir('Okok');
  p.avanzar(20000); await p.worker.pasar();
  assert.equal(p.envios(), 0); assert.equal(p.pedidos.length, 1);
  assert.equal(p.conversaciones[0].humano, true); assert.equal(p.conversaciones[0].humanoHasta, null);
  assert.equal(p.trabajos.at(-1).estado, 'HUMANO');
  assert.equal(p.conversaciones[0].historial.filter((m) => m.rol === 'usuario').length, 2);
});

test('un adjunto anterior, incluso con pie, deriva toda la ráfaga al equipo', async () => {
  const p = paraRafagas();
  await p.recibir('Mi pago', { adjunto: '📷 Foto', media: { id: 'foto' } });
  p.avanzar(4000); await p.recibir('¿Lo revisas?');
  p.avanzar(20000); await p.worker.pasar();
  assert.equal(p.envios(), 0); assert.equal(p.pedidos.length, 0);
  assert.equal(p.conversaciones[0].humano, true); assert.equal(p.conversaciones[0].humanoHasta, null);
  assert.equal(p.trabajos.at(-1).estado, 'HUMANO');
});

test('un reintento con proximoAt se mantiene separado de la nueva ráfaga', async () => {
  const p = paraRafagas();
  await p.recibir('Necesito información');
  Object.assign(p.trabajos[0], { intentos: 1, proximoAt: new Date(NOW.getTime() + 60000) });
  p.avanzar(5000); await p.recibir('¿Cuánto cuesta?');
  assert.equal(p.trabajos[0].estado, 'PENDIENTE');
  assert.equal(p.trabajos[0].proximoAt.getTime(), NOW.getTime() + 60000);
});

test('los comentarios públicos se procesan sin espera', async () => {
  const p = paraRafagas();
  await p.recibir('Info', { tipo: 'comentario', comentarioId: 'comentario' });
  await p.worker.pasar(); assert.equal(p.envios(), 2);
});

test('la espera es configurable y no agrupa clientes ni canales distintos', async () => {
  const p = paraRafagas({ esperaMs: 3000 });
  await p.recibir('Necesito información');
  await p.recibir('¿Precio?', { contacto: 'otra-persona' });
  await p.recibir('¿Precio?', { canal: 'facebook' });
  await p.worker.pasar(); assert.equal(p.envios(), 0);
  p.avanzar(3000); await p.worker.pasar(); assert.equal(p.envios(), 3);
});

// Video de la publicación (27-dic-2026).
test('comentario de Facebook: el motor recibe lo que se dice en el video del post', async () => {
  const pedidos = [];
  const transcripciones = { delPost: async (postId) => (postId === '111_222' ? 'En este video te enseño a bajar la IA de Turnitin' : ''), guardado: async () => null };
  const p = preparar({ transcripciones, pensar: (e) => { pedidos.push(e); return { texto: 'Info' }; } });
  comentarioDe(p);
  Object.assign(p.trabajo.evento, { canal: 'facebook', postId: '111_222' });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(pedidos[0].video, 'En este video te enseño a bajar la IA de Turnitin');
  assert.equal(p.trabajo.estado, 'ENVIADO');
});

test('comentario: si transcribir falla, responde igual sin el video', async () => {
  const pedidos = [];
  const transcripciones = { delPost: async () => { throw new Error('base caída'); }, guardado: async () => null };
  const p = preparar({ transcripciones, pensar: (e) => { pedidos.push(e); return { texto: 'Info' }; } });
  comentarioDe(p);
  Object.assign(p.trabajo.evento, { canal: 'facebook', postId: '111_222' });
  await p.worker.procesar(copy(p.trabajo), p.lock());
  assert.equal(pedidos[0].video, undefined);
  assert.equal(p.trabajo.estado, 'ENVIADO');
});

test('Messenger tras un comentario: se enlaza con su post y el bot recibe el video', async () => {
  const pedidos = [];
  const transcripciones = { delPost: async () => '', guardado: async (id) => (id === '111_222' ? { publicacion: 'Comenta SKILL', video: 'Te enseño a bajar la IA' } : null) };
  const p = preparar({ transcripciones, pensar: (e) => { pedidos.push(e); return { texto: 'Claro' }; } });
  p.trabajos.push({ id: 't0', clave: 'k0', conversacionId: 'c0', autor: 'CLIENTE', estado: 'ENVIADO', metaId: 'm_priv', respuesta: 'Hola, el Humanizador…', evento: { tipo: 'comentario', postId: '111_222' }, createdAt: NOW });
  await p.worker.recibir([{ canal: 'facebook', cuenta: 'fb1', contacto: 'psid9', evento: 'm_9', tipo: 'privado', texto: '¿Y sirve con Word?', timestamp: NOW.toISOString(), eco: false, previo: 'Hola, el Humanizador…', previoId: 'm_priv' }]);
  const c = p.conversaciones.find((r) => r.contacto === 'psid9');
  assert.equal(c.publicacionId, '111_222');
  const t = p.trabajos.find((x) => x.conversacionId === c.id && x.estado === 'PENDIENTE');
  Object.assign(c, { queueLease: 'lease9', queueUntil: new Date(NOW.getTime() + 60000), ultimoDelClienteAt: NOW });
  await p.worker.procesar(copy(t), { lease: 'lease9', c: copy(c) });
  assert.equal(pedidos[0].video, 'Te enseño a bajar la IA');
  assert.equal(pedidos[0].publicacion, 'Comenta SKILL');
});

test('Messenger tras un comentario: sin ID de Meta se enlaza por el texto de la respuesta privada', async () => {
  const transcripciones = { delPost: async () => '', guardado: async () => null };
  const p = preparar({ transcripciones });
  p.trabajos.push({ id: 't0', clave: 'k0', conversacionId: 'c0', autor: 'CLIENTE', estado: 'ENVIADO', metaId: null, respuesta: 'Hola, el Método…', evento: { tipo: 'comentario', postId: '333_444' }, createdAt: NOW });
  await p.worker.recibir([{ canal: 'facebook', cuenta: 'fb1', contacto: 'psid8', evento: 'm_8', tipo: 'privado', texto: 'Precio', timestamp: NOW.toISOString(), eco: false, previo: 'Hola, el Método…' }]);
  assert.equal(p.conversaciones.find((r) => r.contacto === 'psid8').publicacionId, '333_444');
});
