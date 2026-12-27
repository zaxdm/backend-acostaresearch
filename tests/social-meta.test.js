'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { firmaValida, extraerEventos, enviar, MetaError, ventanaAbierta, publicacion, videoDelPost, comentariosRecientes, mensajesRecientes } = require('../src/modules/social-bot/social.meta');

const config = { facebookPageId: '111', instagramAccountId: '222', whatsappPhoneNumberId: '333' };
const tiempo = 1794680000000;
const fb = (messaging, changes = [], id = '111') => ({ object: 'page', entry: [{ id, time: tiempo / 1000, messaging, changes }] });
const dm = (extra = {}) => ({ sender: { id: '999' }, recipient: { id: '111' }, timestamp: tiempo, message: { mid: 'm1', text: 'Hola' }, ...extra });
const wa = (field, value, phone = '333') => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field, value: { metadata: { phone_number_id: phone }, ...value } }] }] });
const ok = (body = { message_id: 'salida-1' }) => ({ ok: true, status: 200, json: async () => body });

test('la firma comprueba el cuerpo exacto y rechaza formatos inválidos y ausencia de secreto', () => {
  const raw = Buffer.from('{"hola":1}');
  const signature = `sha256=${crypto.createHmac('sha256', 'secret').update(raw).digest('hex')}`;
  assert.equal(firmaValida(raw, signature, 'secret'), true);
  assert.equal(firmaValida(Buffer.from('{}'), signature, 'secret'), false);
  assert.equal(firmaValida(raw, `${signature}=extra`, 'secret'), false);
  assert.equal(firmaValida(raw, signature, undefined), false);
  assert.equal(firmaValida('{}', signature, 'secret'), false);
});

test('extrae Messenger solo de la página y destinatario autorizados', () => {
  const [e] = extraerEventos(fb([dm()]), config);
  assert.equal(e.canal, 'facebook'); assert.equal(e.cuenta, '111'); assert.equal(e.contacto, '999');
  assert.equal(e.timestamp, new Date(tiempo).toISOString()); assert.equal(e.eco, false);
  assert.deepEqual(extraerEventos(fb([dm()]), {}), []);
  assert.deepEqual(extraerEventos(fb([dm()], [], 'otra'), config), []);
  assert.deepEqual(extraerEventos(fb([dm({ recipient: { id: 'otra' } })]), config), []);
});

test('ecos de Messenger conservan el contacto y la app para detener al bot sin bucles', () => {
  const [e] = extraerEventos(fb([dm({ sender: { id: '111' }, recipient: { id: '999' }, message: { mid: 'eco', text: 'Te atiendo', is_echo: true, app_id: 'app1' } })]), config);
  assert.equal(e.contacto, '999'); assert.equal(e.eco, true); assert.equal(e.appId, 'app1');
});

test('ignora avisos de leído, entregado y objetos malformados sin lanzar', () => {
  assert.deepEqual(extraerEventos(fb([{ read: {} }, { delivery: {} }]), config), []);
  assert.deepEqual(extraerEventos({ object: 'page', entry: {} }, config), []);
  assert.deepEqual(extraerEventos(null, config), []);
});

test('postback de prueba es explícito y genera un identificador repetible', () => {
  const body = fb([dm({ message: undefined, postback: { payload: 'ACOSTA_PRUEBA', title: 'Probar gratis' } })]);
  const [a] = extraerEventos(body, config); const [b] = extraerEventos(body, config);
  assert.equal(a.accion, 'prueba'); assert.equal(a.texto, 'Quiero probar gratis'); assert.equal(a.evento, b.evento);
  assert.equal(extraerEventos(fb([dm()]), config)[0].accion, undefined);
});

test('extrae únicamente comentarios añadidos por otras personas en Facebook', () => {
  const change = { field: 'feed', value: { item: 'comment', verb: 'add', comment_id: '111_444', from: { id: '999', name: 'Javier' }, message: 'Skill', created_time: tiempo / 1000 } };
  const [e] = extraerEventos(fb([], [change]), config);
  assert.equal(e.comentarioId, '111_444'); assert.equal(e.tipo, 'comentario'); assert.equal(e.nombre, 'Javier');
  assert.deepEqual(extraerEventos(fb([], [{ ...change, value: { ...change.value, verb: 'edited' } }]), config), []);
  assert.deepEqual(extraerEventos(fb([], [{ ...change, value: { ...change.value, from: { id: '111' } } }]), config), []);
});

test('Instagram valida la cuenta y extrae DM, comentario y eco', () => {
  const body = { object: 'instagram', entry: [{ id: '222', time: tiempo / 1000,
    messaging: [dm({ recipient: { id: '222' } })],
    changes: [{ field: 'comments', value: { id: '456', from: { id: '999', username: 'javier' }, text: 'Skill' } }],
  }] };
  const eventos = extraerEventos(body, config);
  assert.equal(eventos.length, 2); assert.equal(eventos[0].canal, 'instagram'); assert.equal(eventos[1].comentarioId, '456');
  assert.deepEqual(extraerEventos(body, { ...config, instagramAccountId: undefined }), []);
});

test('WhatsApp extrae texto y botón de prueba sin aceptar otro número', () => {
  const body = wa('messages', { contacts: [{ wa_id: '51999999999', profile: { name: 'Ana' } }], messages: [
    { id: 'wa1', from: '51999999999', timestamp: String(tiempo / 1000), type: 'text', text: { body: 'Hola' } },
    { id: 'wa2', from: '51999999999', timestamp: String(tiempo / 1000), type: 'interactive', interactive: { button_reply: { id: 'ACOSTA_PRUEBA', title: 'Probar' } } },
  ] });
  const [a, b] = extraerEventos(body, config);
  assert.equal(a.nombre, 'Ana'); assert.equal(a.canal, 'whatsapp'); assert.equal(b.accion, 'prueba');
  assert.deepEqual(extraerEventos(body, {}), []);
  assert.deepEqual(extraerEventos(body, { ...config, whatsappPhoneNumberId: 'otra' }), []);
});

test('el eco de WhatsApp corresponde al destinatario y no entra como mensaje nuevo', () => {
  const [e] = extraerEventos(wa('smb_message_echoes', { message_echoes: [{ id: 'eco1', to: '51999999999', timestamp: '1794680000', type: 'text', text: { body: 'Te atiendo' } }] }), config);
  assert.equal(e.eco, true); assert.equal(e.contacto, '51999999999'); assert.equal(e.texto, 'Te atiendo');
  assert.deepEqual(extraerEventos(wa('messages', { statuses: [{ id: 'wa1' }] }), config), []);
});

test('la ventana usa el evento original y no abre acceso con fecha inválida o futura', () => {
  assert.equal(ventanaAbierta(new Date(tiempo - 1000).toISOString(), tiempo), true);
  assert.equal(ventanaAbierta(new Date(tiempo - 86400000).toISOString(), tiempo), false);
  assert.equal(ventanaAbierta('fecha inválida', tiempo), false);
  assert.equal(ventanaAbierta(new Date(tiempo + 86400000).toISOString(), tiempo), false);
});

test('envío Messenger usa token en cabecera, sin secreto en URL y devuelve id', async () => {
  let url; let options;
  const id = await enviar({ canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'privado' }, 'Hola', { token: 'SECRETO', fetchImpl: async (u, o) => { url = u; options = o; return ok(); } });
  assert.equal(id, 'salida-1'); assert.equal(url, 'https://graph.facebook.com/v25.0/111/messages');
  assert.equal(options.headers.Authorization, 'Bearer SECRETO'); assert.equal(url.includes('SECRETO'), false);
  assert.deepEqual(JSON.parse(options.body).recipient, { id: '999' });
});

test('Instagram Facebook Login envía DM mediante la página y respuestas por replies', async () => {
  const urls = []; const bodies = [];
  const opts = { token: 'test', facebookPageId: '111', fetchImpl: async (url, options) => { urls.push(url); bodies.push(JSON.parse(options.body)); return ok({ id: 'salida' }); } };
  await enviar({ canal: 'instagram', cuenta: '222', contacto: '999', tipo: 'privado' }, 'Hola', opts);
  await enviar({ canal: 'instagram', cuenta: '222', contacto: '999', tipo: 'comentario', comentarioId: '456' }, 'Hola', opts);
  assert.equal(urls[0], 'https://graph.facebook.com/v25.0/111/messages');
  assert.equal(urls[1], 'https://graph.facebook.com/v25.0/456/replies');
  assert.deepEqual(bodies[0], { recipient: { id: '999' }, message: { text: 'Hola' } });
  assert.deepEqual(bodies[1], { message: 'Hola' });
});

test('Facebook comenta por comments y WhatsApp manda por el número de negocio', async () => {
  const calls = []; const opts = { token: 'test', fetchImpl: async (url, o) => { calls.push({ url, body: JSON.parse(o.body) }); return ok({ messages: [{ id: 'wa1' }] }); } };
  await enviar({ canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'comentario', comentarioId: '111_456' }, 'Hola', opts);
  await enviar({ canal: 'whatsapp', cuenta: '333', contacto: '51999999999', tipo: 'privado' }, 'Hola', opts);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v25.0/111_456/comments');
  assert.equal(calls[1].body.messaging_product, 'whatsapp'); assert.equal(calls[1].body.to, '51999999999');
});

test('rechaza mensajes largos, sin token o identificadores inyectados antes de enviar', async () => {
  let llamadas = 0; const opts = { token: 'test', facebookPageId: '111', fetchImpl: async () => { llamadas++; return ok(); } };
  const e = { canal: 'instagram', cuenta: '222', contacto: '999', tipo: 'privado' };
  await assert.rejects(enviar(e, 'á'.repeat(501), opts), (error) => error.permanente);
  await assert.rejects(enviar({ ...e, contacto: '../messages?token=otro' }, 'Hola', opts), (error) => error.permanente);
  await assert.rejects(enviar(e, 'Hola', { ...opts, token: undefined }), (error) => error.permanente);
  assert.equal(llamadas, 0);
});

test('red, timeout, 5xx o éxito sin id son ambiguos y no autorizan reenvío automático', async () => {
  const e = { canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'privado' };
  for (const fetchImpl of [async () => { throw new Error('network'); }, async () => ({ ok: false, status: 503, json: async () => ({ error: {} }) }), async () => ok({})]) {
    await assert.rejects(enviar(e, 'Hola', { token: 'test', fetchImpl }), (error) => error instanceof MetaError && error.ambiguo && !error.permanente);
  }
});

test('429 es reintentable y token inválido es permanente sin exponer mensaje de Meta', async () => {
  const e = { canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'privado' };
  await assert.rejects(enviar(e, 'Hola', { token: 'test', fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ error: { code: 4 } }) }) }), (error) => !error.ambiguo && !error.permanente);
  await assert.rejects(enviar(e, 'Hola', { token: 'test', fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 190, message: 'SECRETO' } }) }) }), (error) => error.permanente && !error.message.includes('SECRETO'));
});

test('la respuesta privada a un comentario va a la página con recipient.comment_id', async () => {
  const calls = [];
  const opts = { token: 'test', facebookPageId: '111', fetchImpl: async (url, o) => { calls.push({ url, body: JSON.parse(o.body) }); return ok({ message_id: 'm1' }); } };
  await enviar({ canal: 'instagram', cuenta: '222', contacto: '999', tipo: 'respuesta_privada', comentarioId: '456' }, 'Info', opts);
  await enviar({ canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'respuesta_privada', comentarioId: '111_456' }, 'Info', opts);
  assert.equal(calls[0].url, 'https://graph.facebook.com/v25.0/111/messages');
  assert.deepEqual(calls[0].body, { recipient: { comment_id: '456' }, message: { text: 'Info' } });
  assert.equal(calls[1].url, 'https://graph.facebook.com/v25.0/111/messages');
  assert.deepEqual(calls[1].body.recipient, { comment_id: '111_456' });
  await assert.rejects(() => enviar({ canal: 'instagram', cuenta: '222', contacto: '999', tipo: 'respuesta_privada', comentarioId: '../x' }, 'Info', opts));
});

test('lee el texto del post del comentario y nunca bloquea si falla', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return ok({ media: { caption: 'Comenta SKILL' }, message: 'Post de Facebook' }); };
  assert.equal(await publicacion({ canal: 'instagram', comentarioId: '456' }, { token: 't', fetchImpl }), 'Comenta SKILL');
  assert.equal(await publicacion({ canal: 'facebook', postId: '111_222' }, { token: 't', fetchImpl }), 'Post de Facebook');
  assert.match(urls[0], /\/456\?fields=media%7Bcaption%7D$/); assert.match(urls[1], /\/111_222\?fields=message$/);
  assert.equal(await publicacion({ canal: 'instagram', comentarioId: '456' }, { token: 't', fetchImpl: async () => { throw new Error('red'); } }), '');
  assert.equal(await publicacion({ canal: 'facebook' }, { token: 't', fetchImpl }), '');
  assert.equal(await publicacion({ canal: 'instagram', comentarioId: '../x' }, { token: 't', fetchImpl }), '');
});

test('lee por la API los comentarios de Facebook que el webhook no trae, con la misma clave', async () => {
  let url = '';
  const fetchImpl = async (u, o) => { url = u; assert.equal(o.headers.Authorization, 'Bearer tok'); return { ok: true, json: async () => ({ data: [{ id: '111_5', comments: { data: [
    { id: '5_1', message: 'Skill', created_time: '2026-11-15T19:01:00+0000', can_reply_privately: true },
    { id: '5_2', message: 'Skill', created_time: '2026-11-15T19:02:00+0000', can_reply_privately: false },
    { id: '5_3', message: 'Gracias', created_time: '2026-11-15T19:03:00+0000', can_reply_privately: true, from: { id: '111', name: 'Acosta' } },
    { id: '5_4', message: 'Skill', created_time: '2026-11-10T19:03:00+0000', can_reply_privately: true },
    { id: '5_5', message: 'Info', created_time: '2026-11-15T19:04:00+0000', can_reply_privately: true, from: { id: '77', name: 'Ana Pérez' } },
  ] } }] }) }; };
  const ev = await comentariosRecientes({ token: 'tok', facebookPageId: '111', desde: new Date('2026-11-14T00:00:00Z'), fetchImpl });
  assert.match(url, /\/111\/posts\?fields=/);
  assert.deepEqual(ev.map((e) => e.evento), ['comment-5_1', 'comment-5_5']);
  assert.equal(ev[0].contacto, 'comentario-5_1'); assert.equal(ev[0].postId, '111_5'); assert.equal(ev[0].tipo, 'comentario');
  assert.equal(ev[0].timestamp, '2026-11-15T19:01:00.000Z');
  assert.equal(ev[1].contacto, '77'); assert.equal(ev[1].nombre, 'Ana Pérez');
});

test('si Meta rechaza la lectura de comentarios se avisa con un error, sin token: nada', async () => {
  assert.deepEqual(await comentariosRecientes({ facebookPageId: '111' }), []);
  const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'No permitido', code: 10 } }) });
  await assert.rejects(comentariosRecientes({ token: 't', facebookPageId: '111', fetchImpl }), /No permitido/);
});

// Sondeo de Messenger: Meta devuelve los mensajes del más nuevo al más viejo.
const AHORA = Date.parse('2026-11-23T14:20:00Z');
const msg = (id, at, de, texto, tags = []) => ({ id, message: texto, created_time: at, from: { id: de, name: de === '111' ? 'Página' : 'Pablo' }, tags: { data: tags.map((name) => ({ name })) } });
const conv = (...mensajes) => ({ updated_time: mensajes[0].created_time, participants: { data: [{ id: '77' }, { id: '111' }] }, messages: { data: mensajes } });
const leer = async (convs, extra = {}) => {
  let url = '';
  const fetchImpl = async (u) => { url = u; return ok({ data: convs }); };
  const ev = await mensajesRecientes({ token: 'tok', facebookPageId: '111', desde: new Date(AHORA - 86400000), ahora: AHORA, fetchImpl, ...extra });
  return { ev, url };
};
const privada = [
  msg('m_priv', '2026-11-23T12:10:49+0000', '111', 'El Método de Tesis te guía…', ['inbox', 'sent', 'source:pages:private_reply']),
  msg('m_nota', '2026-11-23T12:10:49+0000', '111', 'Estás respondiendo el comentario de un usuario…', ['inbox', 'sent', 'source:web']),
];

test('Messenger: lo que el cliente escribe tras la respuesta privada se atiende, con esa respuesta como contexto', async () => {
  const { ev, url } = await leer([conv(msg('m_2', '2026-11-23T12:11:30+0000', '77', 'Precio?'), msg('m_1', '2026-11-23T12:11:15+0000', '77', 'Haber'), ...privada)]);
  assert.match(url, /\/111\/conversations\?platform=messenger&fields=/);
  assert.deepEqual(ev.map((e) => e.evento), ['m_1', 'm_2']);
  assert.equal(ev[0].contacto, '77'); assert.equal(ev[0].tipo, 'privado'); assert.equal(ev[0].eco, false); assert.equal(ev[0].canal, 'facebook');
  assert.equal(ev[0].previo, 'El Método de Tesis te guía…'); assert.equal(ev[0].timestamp, '2026-11-23T12:11:15.000Z');
  assert.equal(ev[0].previoId, 'm_priv');
});

test('Messenger: con el mid como clave, el mismo mensaje por webhook y por sondeo es el mismo evento', async () => {
  const { ev } = await leer([conv(msg('m1', new Date(tiempo).toISOString(), '999', 'Hola'))].map((c) => ({ ...c, participants: { data: [{ id: '999' }, { id: '111' }] } })), { desde: new Date(tiempo - 1000), ahora: tiempo });
  const [w] = extraerEventos(fb([dm()]), config);
  for (const k of ['canal', 'cuenta', 'contacto', 'evento', 'texto', 'tipo', 'eco', 'timestamp']) assert.equal(ev[0][k], w[k], k);
});

test('Messenger: si la página ya contestó después, no hay nada que responder; lo viejo tampoco', async () => {
  const contestado = conv(msg('m_eq', '2026-11-23T13:00:00+0000', '111', 'Buenos días', ['source:web']), msg('m_1', '2026-11-23T12:11:15+0000', '77', 'Haber'), ...privada);
  assert.deepEqual((await leer([contestado])).ev, []);
  const viejo = conv(msg('m_v', '2026-11-22T10:00:00+0000', '77', 'Hola'));
  assert.deepEqual((await leer([viejo])).ev, []);
});

test('Messenger: un mensaje reciente del equipo llega como eco antes que lo del cliente, y la nota de Meta no cuenta', async () => {
  const c = conv(msg('m_3', '2026-11-23T14:16:00+0000', '77', 'Gracias'), msg('m_eq', '2026-11-23T14:15:00+0000', '111', 'Te paso el precio', ['source:mobile']), msg('m_1', '2026-11-23T14:10:00+0000', '77', 'Hola'));
  const { ev } = await leer([c]);
  assert.deepEqual(ev.map((e) => [e.evento, e.eco]), [['m_eq', true], ['m_3', false]]);
  // Solo la respuesta privada y su nota (sin equipo): no hay eco, el bot no se pausa.
  const soloPrivada = (await leer([conv(msg('m_1', '2026-11-23T14:19:00+0000', '77', 'Haber'), ...privada.map((m) => ({ ...m, created_time: '2026-11-23T14:18:00+0000' })))])).ev;
  assert.deepEqual(soloPrivada.map((e) => [e.evento, e.eco]), [['m_1', false]]);
});

test('si Meta rechaza la lectura de Messenger se avisa con un error, sin token: nada', async () => {
  assert.deepEqual(await mensajesRecientes({ facebookPageId: '111' }), []);
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Token caído', code: 190 } }) });
  await assert.rejects(mensajesRecientes({ token: 't', facebookPageId: '111', fetchImpl }), (e) => e.code === 190 && e.status === 401);
});

test('lee la agenda del WhatsApp Business (smb_app_state_sync) solo del número propio', () => {
  const { extraerContactos } = require('../src/modules/social-bot/social.meta');
  const cuerpo = (id) => ({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'smb_app_state_sync', value: {
    messaging_product: 'whatsapp', metadata: { phone_number_id: id },
    state_sync: [
      { type: 'contact', contact: { full_name: 'Pablo Morales', first_name: 'Pablo', phone_number: '16505551234', user_id: 'US.1' }, action: 'add', metadata: { timestamp: '1739321024' } },
      { type: 'contact', contact: { phone_number: '51911222333', user_id: 'PE.2' }, action: 'remove', metadata: { timestamp: '1739321025' } },
      { type: 'contact', contact: { full_name: 'Sin número', user_id: 'PE.3' }, action: 'add', metadata: { timestamp: '1739321026' } },
    ] } }] }] });
  assert.deepEqual(extraerContactos(cuerpo('923'), { whatsappPhoneNumberId: '923' }), [
    { cuenta: '923', contacto: '16505551234', nombre: 'Pablo Morales', quitar: false },
    { cuenta: '923', contacto: '51911222333', nombre: '', quitar: true },
  ]);
  assert.deepEqual(extraerContactos(cuerpo('otro'), { whatsappPhoneNumberId: '923' }), []);
});

test('WhatsApp: fotos, documentos, audios y videos se nombran; las reacciones no son mensajes (11-dic-2026)', () => {
  const msg = (m) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: '923' }, messages: [{ from: '51911222333', id: `wamid.${m.type}`, timestamp: '1797000000', ...m }] } }] }] });
  const uno = (m) => extraerEventos(msg(m), { whatsappPhoneNumberId: '923' })[0];
  assert.equal(uno({ type: 'image', image: { caption: 'mi pago' } }).adjunto, '📷 Foto: mi pago');
  assert.equal(uno({ type: 'image', image: {} }).texto, '');
  assert.equal(uno({ type: 'document', document: { filename: 'tesis.docx' } }).adjunto, '📄 Documento: tesis.docx');
  assert.equal(uno({ type: 'audio', audio: { voice: true } }).adjunto, '🎤 Nota de voz');
  assert.equal(uno({ type: 'video', video: {} }).adjunto, '🎥 Video');
  assert.equal(uno({ type: 'sticker', sticker: {} }).adjunto, '💟 Sticker');
  assert.equal(uno({ type: 'text', text: { body: 'hola' } }).adjunto, undefined);
  assert.equal(uno({ type: 'reaction', reaction: { emoji: '👍' } }), undefined);
});
test('Messenger e Instagram: los adjuntos se nombran por su tipo', () => {
  const cuerpo = (message) => ({ object: 'page', entry: [{ id: 'pg', messaging: [{ sender: { id: 'u1' }, recipient: { id: 'pg' }, timestamp: 1797000000000, message: { mid: 'm1', ...message } }] }] });
  assert.equal(extraerEventos(cuerpo({ attachments: [{ type: 'image' }, { type: 'image' }] }), { facebookPageId: 'pg' })[0].adjunto, '📷 Foto');
  assert.equal(extraerEventos(cuerpo({ attachments: [{ type: 'file' }] }), { facebookPageId: 'pg' })[0].adjunto, '📄 Documento');
  assert.equal(extraerEventos(cuerpo({ text: 'hola' }), { facebookPageId: 'pg' })[0].adjunto, undefined);
});

test('Adjuntos: se guarda lo necesario para descargarlos desde la app', () => {
  const msg = (m) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: '923' }, messages: [{ from: '51911222333', id: 'wamid.x', timestamp: '1797000000', ...m }] } }] }] });
  const uno = (m) => extraerEventos(msg(m), { whatsappPhoneNumberId: '923' })[0];
  assert.deepEqual(uno({ type: 'document', document: { id: '123456', mime_type: 'application/pdf', filename: 'tesis.pdf' } }).media,
    { id: '123456', tipo: 'document', mime: 'application/pdf', nombre: 'tesis.pdf' });
  assert.equal(uno({ type: 'image', image: { id: '../x' } }).media, undefined);
  assert.equal(uno({ type: 'location', location: {} }).media, undefined);
  const fb = { object: 'page', entry: [{ id: 'pg', messaging: [{ sender: { id: 'u1' }, recipient: { id: 'pg' }, timestamp: 1797000000000,
    message: { mid: 'm1', attachments: [{ type: 'file', payload: { url: 'https://cdn.fbsbx.com/v/t59/a.pdf' } }] } }] }] };
  assert.deepEqual(extraerEventos(fb, { facebookPageId: 'pg' })[0].media, { url: 'https://cdn.fbsbx.com/v/t59/a.pdf', tipo: 'document', mime: '', nombre: '' });
});

test('descargarMedia: WhatsApp pide la dirección a Meta y la baja con el token; no sigue direcciones ajenas', async () => {
  const { descargarMedia } = require('../src/modules/social-bot/social.meta');
  const llamadas = [];
  const fetchImpl = async (url, opciones) => {
    llamadas.push([url, opciones.headers.Authorization]);
    if (url.startsWith('https://graph.facebook.com/')) return { ok: true, status: 200, json: async () => ({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'application/pdf' }) };
    return { ok: true, status: 200, body: {}, headers: new Map([['content-length', '10']]) };
  };
  const r = await descargarMedia({ id: '123' }, { canal: 'whatsapp', token: 'tk', fetchImpl });
  assert.equal(r.mime, 'application/pdf');
  assert.equal(r.largo, 10);
  assert.deepEqual(llamadas.map((l) => l[1]), ['Bearer tk', 'Bearer tk']);
  await assert.rejects(descargarMedia({ url: 'https://evil.example.com/a.pdf' }, { canal: 'facebook', token: 'tk', fetchImpl }), MetaError);
  await assert.rejects(descargarMedia({ url: 'http://cdn.fbsbx.com/a.pdf' }, { canal: 'facebook', token: 'tk', fetchImpl }), MetaError);
  await assert.rejects(descargarMedia({ id: 'x/../y' }, { canal: 'whatsapp', token: 'tk', fetchImpl }), MetaError);
  const caducado = async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 100 } }) });
  await assert.rejects(descargarMedia({ id: '123' }, { canal: 'whatsapp', token: 'tk', fetchImpl: caducado }), /30 días/);
});

test('WhatsApp: lo que el negocio se manda a sí mismo no abre un chat', () => {
  const cuerpo = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'smb_message_echoes', value: {
    metadata: { phone_number_id: '923', display_phone_number: '51 923 095 940' },
    message_echoes: [{ from: '51923095940', to: '51923095940', id: 'wamid.yo', timestamp: '1797000000', type: 'text', text: { body: 'nota' } },
      { from: '51923095940', to: '51911222333', id: 'wamid.otro', timestamp: '1797000000', type: 'text', text: { body: 'hola' } }] } }] }] };
  assert.deepEqual(extraerEventos(cuerpo, { whatsappPhoneNumberId: '923' }).map((e) => e.contacto), ['51911222333']);
});

test('Citar: WhatsApp manda context y Messenger reply_to', async () => {
  const cuerpos = [];
  const fetchImpl = async (_url, o) => { cuerpos.push(JSON.parse(o.body)); return ok(); };
  await enviar({ canal: 'whatsapp', cuenta: '333', contacto: '51911222333', tipo: 'privado', citaId: 'wamid.A' }, 'Sí', { token: 't', fetchImpl });
  await enviar({ canal: 'facebook', cuenta: '111', contacto: '999', tipo: 'privado', citaId: 'm_B' }, 'Sí', { token: 't', fetchImpl });
  assert.deepEqual(cuerpos[0].context, { message_id: 'wamid.A' });
  assert.deepEqual(cuerpos[1].message.reply_to, { mid: 'm_B' });
});

test('enviarArchivo: WhatsApp sube el archivo y manda su id; Instagram se rechaza', async () => {
  const { enviarArchivo, tipoDeMime } = require('../src/modules/social-bot/social.meta');
  assert.equal(tipoDeMime('image/jpeg'), 'image');
  assert.equal(tipoDeMime('application/pdf'), 'document');
  assert.equal(tipoDeMime('audio/ogg'), 'audio');
  const pedidos = [];
  const fetchImpl = async (url, o) => {
    pedidos.push({ url, o });
    return url.endsWith('/media') ? ok({ id: '777' }) : ok({ messages: [{ id: 'wamid.S' }] });
  };
  const r = await enviarArchivo({ canal: 'whatsapp', cuenta: '333', contacto: '51911222333' }, { bytes: Buffer.from('%PDF'), mime: 'application/pdf', nombre: 'guia.pdf', texto: 'Aquí está' }, { token: 't', fetchImpl });
  assert.deepEqual(r, { metaId: 'wamid.S', tipo: 'document', mediaId: '777' });
  assert.ok(pedidos[0].o.body instanceof FormData);
  assert.deepEqual(JSON.parse(pedidos[1].o.body).document, { id: '777', caption: 'Aquí está', filename: 'guia.pdf' });
  await assert.rejects(enviarArchivo({ canal: 'instagram', cuenta: '1', contacto: '2' }, { bytes: Buffer.from('x'), mime: 'image/jpeg', nombre: 'a.jpg' }, { token: 't', fetchImpl }), /Instagram/);
});

test('Plantillas: lista solo las aprobadas y envía con sus datos', async () => {
  const { plantillas, enviarPlantilla } = require('../src/modules/social-bot/social.meta');
  const lista = await plantillas({ waba: '55', token: 't', fetchImpl: async () => ok({ data: [
    { name: 'retomar', language: 'es', status: 'APPROVED', category: 'MARKETING', components: [{ type: 'BODY', text: 'Hola {{1}}, ¿pudiste verlo?' }] },
    { name: 'otra', language: 'es', status: 'PENDING', components: [] },
  ] }) });
  assert.deepEqual(lista, [{ nombre: 'retomar', idioma: 'es', categoria: 'MARKETING', texto: 'Hola {{1}}, ¿pudiste verlo?', variables: 1 }]);
  await assert.rejects(plantillas({ token: 't', fetchImpl: async () => ok({}) }), /WABA/);
  let cuerpo;
  const id = await enviarPlantilla({ canal: 'whatsapp', cuenta: '333', contacto: '51911222333' }, { nombre: 'retomar', idioma: 'es', variables: ['Ana'] },
    { token: 't', fetchImpl: async (_u, o) => { cuerpo = JSON.parse(o.body); return ok({ messages: [{ id: 'wamid.T' }] }); } });
  assert.equal(id, 'wamid.T');
  assert.deepEqual(cuerpo.template.components[0].parameters, [{ type: 'text', text: 'Ana' }]);
});

test('WhatsApp con nombre de usuario: llega sin número (from_user_id) y se responde por recipient (11-dic-2026)', async () => {
  const body = wa('messages', {
    contacts: [{ profile: { name: '', username: 'alverjitaazul' }, user_id: 'PE.13491208655302741918' }],
    messages: [{ from_user_id: 'PE.13491208655302741918', id: 'wamid.u1', timestamp: '1797025735', type: 'text', text: { body: 'Hola, me podría brindar mas información' } }],
  });
  const [e] = extraerEventos(body, config);
  assert.equal(e.contacto, 'PE.13491208655302741918');
  assert.equal(e.nombre, '@alverjitaazul');
  assert.equal(e.texto, 'Hola, me podría brindar mas información');
  const calls = []; const opts = { token: 'test', fetchImpl: async (url, o) => { calls.push(JSON.parse(o.body)); return ok({ messages: [{ id: 'wa2' }] }); } };
  await enviar({ canal: 'whatsapp', cuenta: '333', contacto: e.contacto, tipo: 'privado' }, 'Hola', opts);
  assert.equal(calls[0].recipient, 'PE.13491208655302741918');
  assert.equal(calls[0].to, undefined);
  assert.deepEqual(extraerEventos(wa('messages', { messages: [{ from_user_id: 'no válido', id: 'x', type: 'text', text: { body: 'a' } }] }), config), []);
});

test('WhatsApp usa el wa_id asociado al BSUID sin tomar el teléfono de otro contacto', () => {
  const contacts = [
    { wa_id: '59170000000', user_id: 'BO.2', profile: { name: 'Otra persona' } },
    { wa_id: '51999999999', user_id: 'PE.1', profile: { name: 'Ana' } },
  ];
  const mensaje = { from_user_id: 'PE.1', id: 'wamid.pais', timestamp: '1794680000', type: 'text', text: { body: 'Vengo del Live' } };
  const [e] = extraerEventos(wa('messages', { contacts, messages: [mensaje] }), config);
  assert.equal(e.contacto, '51999999999');
  assert.equal(e.nombre, 'Ana');
  const [sinNumero] = extraerEventos(wa('messages', { contacts: contacts.slice(0, 1), messages: [mensaje] }), config);
  assert.equal(sinNumero.contacto, 'PE.1');
});

test('WhatsApp conserva from numérico y la clave de conversación aunque también llegue un BSUID', () => {
  const mensaje = { from: '51999999999', id: 'wamid.numero', type: 'text', text: { body: 'Hola' } };
  const [antes] = extraerEventos(wa('messages', { messages: [mensaje] }), config);
  const [ahora] = extraerEventos(wa('messages', {
    contacts: [{ wa_id: '51988888888', user_id: 'PE.1' }], messages: [{ ...mensaje, from_user_id: 'PE.1' }],
  }), config);
  assert.equal(ahora.contacto, antes.contacto);
  const clave = (e) => crypto.createHash('sha256').update(JSON.stringify([e.canal, e.cuenta, e.contacto])).digest('hex');
  assert.equal(clave(ahora), clave(antes));
  const [eco] = extraerEventos(wa('smb_message_echoes', {
    contacts: [{ wa_id: '51999999999', user_id: 'PE.1' }], message_echoes: [{ ...mensaje, to_user_id: 'PE.1' }],
  }), config);
  assert.equal(eco.contacto, antes.contacto);
  assert.equal(eco.eco, true);
});

test('videoDelPost: encuentra el video del reel y su dirección temporal', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('/111_222?')) return ok({ attachments: { data: [{ media_type: 'photo', target: { id: '9' } }, { media_type: 'video', target: { id: '555' } }] } });
    return ok({ source: 'https://video.fbcdn.net/v.mp4', length: 58.3 });
  };
  assert.deepEqual(await videoDelPost('111_222', { token: 't', fetchImpl }), { id: '555', url: 'https://video.fbcdn.net/v.mp4', segundos: 58.3 });
  assert.match(urls[0], /\/111_222\?fields=attachments/); assert.match(urls[1], /\/555\?fields=source%2Clength$/);
});

test('videoDelPost: sin video devuelve null, con error de Meta lanza y no acepta IDs raros', async () => {
  assert.equal(await videoDelPost('111_222', { token: 't', fetchImpl: async () => ok({ attachments: { data: [{ media_type: 'photo', target: { id: '9' } }] } }) }), null);
  assert.equal(await videoDelPost('111_222', { token: 't', fetchImpl: async () => ok({}) }), null);
  await assert.rejects(videoDelPost('111_222', { token: 't', fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: { message: 'Sin permiso', code: 10 } }) }) }), /Sin permiso/);
  assert.equal(await videoDelPost('../x', { token: 't', fetchImpl: async () => { throw new Error('no debe llamar'); } }), null);
});
