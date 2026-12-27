'use strict';

const crypto = require('node:crypto');
const { nombrePerfil } = require('./social.inbox');

// Facebook Login + linked professional Instagram account. These adapters do not
// use graph.instagram.com tokens or the Instagram Login permission family.
// https://developers.facebook.com/docs/messenger-platform/getting-started/quick-start
// https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-pages
// https://developers.facebook.com/docs/graph-api/webhooks/reference/instagram
// https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes
const GRAPH = 'https://graph.facebook.com';
const MAX_TEXT = Object.freeze({ facebook: 2000, instagram: 1000, whatsapp: 4000 });
const WINDOW_MS = 24 * 60 * 60 * 1000;
const lista = (value) => Array.isArray(value) ? value : [];
const cadena = (value) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';

function firmaValida(rawBody, header, secret) {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'));
}

function fecha(valor, unidad = 'ms') {
  const numero = Number(valor);
  // Missing/invalid timestamps deliberately do not open the messaging window.
  if (!Number.isFinite(numero) || numero <= 0) return new Date(0).toISOString();
  const date = new Date(unidad === 's' ? numero * 1000 : numero);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString();
}

function ventanaAbierta(timestamp, ahora = Date.now()) {
  const value = new Date(timestamp).getTime();
  const current = Number(ahora instanceof Date ? ahora.getTime() : ahora);
  return Number.isFinite(value) && value > 0 && value <= current + 60000 && current - value < WINDOW_MS;
}

function textoWhatsapp(mensaje) {
  return cadena(mensaje.text?.body || mensaje.button?.text ||
    mensaje.interactive?.button_reply?.title || mensaje.interactive?.list_reply?.title).trim();
}

// Agenda del WhatsApp Business (coexistencia): cada contacto que se añade, edita o quita
// llega por el webhook smb_app_state_sync. Sin número (usuario con nombre de usuario) no sirve.
// https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_app_state_sync
function extraerContactos(body, { whatsappPhoneNumberId } = {}) {
  const contactos = [];
  if (body?.object !== 'whatsapp_business_account' || !whatsappPhoneNumberId) return contactos;
  for (const entry of lista(body.entry)) for (const change of lista(entry?.changes)) {
    const value = change?.value;
    if (change?.field !== 'smb_app_state_sync' || cadena(value?.metadata?.phone_number_id) !== cadena(whatsappPhoneNumberId)) continue;
    for (const s of lista(value.state_sync)) {
      const contacto = cadena(s?.contact?.phone_number).replace(/\D/g, '');
      if (s?.type !== 'contact' || !/^\d{5,20}$/.test(contacto) || !['add', 'remove'].includes(s.action)) continue;
      contactos.push({ cuenta: cadena(whatsappPhoneNumberId), contacto, nombre: cadena(s.contact.full_name || s.contact.first_name).slice(0, 120), quitar: s.action === 'remove' });
    }
  }
  return contactos;
}

// Qué mandó cuando no es texto (11-dic-2026): se muestra «📷 Foto», «📄 Documento: x.pdf»…
// en vez de «(Adjunto no procesado)». El bot sigue sin leerlos: van al equipo como antes.
const corto = (t, n = 80) => { const s = cadena(t).replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
function adjuntoWhatsapp(m) {
  const pie = (x) => (x?.caption ? `: ${corto(x.caption)}` : '');
  switch (m?.type) {
    case 'image': return `📷 Foto${pie(m.image)}`;
    case 'video': return `🎥 Video${pie(m.video)}`;
    case 'audio': return m.audio?.voice ? '🎤 Nota de voz' : '🎵 Audio';
    case 'document': return `📄 Documento${m.document?.filename ? `: ${corto(m.document.filename, 60)}` : ''}${m.document?.caption ? ` · ${corto(m.document.caption)}` : ''}`;
    case 'sticker': return '💟 Sticker';
    case 'location': return `📍 Ubicación${m.location?.name ? `: ${corto(m.location.name)}` : ''}`;
    case 'contacts': return `👤 Contacto${m.contacts?.[0]?.name?.formatted_name ? `: ${corto(m.contacts[0].name.formatted_name, 60)}` : ''}`;
    case 'order': return '🛒 Pedido';
    default: return m?.type && m.type !== 'text' ? '📎 Archivo o mensaje no compatible' : '';
  }
}
// Lo necesario para descargar el archivo desde la app (11-dic-2026): en WhatsApp, el id del
// archivo en Meta (vale unos 30 días); en Messenger e Instagram, la dirección del archivo.
const MEDIA_WA = ['image', 'video', 'audio', 'document', 'sticker'];
function mediaWhatsapp(m) {
  const x = MEDIA_WA.includes(m?.type) ? m[m.type] : null;
  const id = cadena(x?.id);
  if (!/^\d{1,40}$/.test(id)) return null;
  return { id, tipo: m.type, mime: cadena(x.mime_type).slice(0, 120), nombre: cadena(x.filename).slice(0, 200) };
}
const MEDIA_META = { image: 'image', video: 'video', audio: 'audio', file: 'document' };
function mediaMeta(message) {
  const a = lista(message?.attachments).find((x) => MEDIA_META[x?.type] && /^https:\/\//.test(cadena(x?.payload?.url)));
  return a ? { url: cadena(a.payload.url).slice(0, 2000), tipo: message?.sticker_id ? 'sticker' : MEDIA_META[a.type], mime: '', nombre: '' } : null;
}
const ADJUNTO_META = { image: '📷 Foto', video: '🎥 Video', audio: '🎤 Audio', file: '📄 Documento', location: '📍 Ubicación', fallback: '🔗 Enlace', share: '🔗 Publicación compartida', story_mention: '📣 Te mencionó en su historia', reel: '🎬 Reel', ig_reel: '🎬 Reel', template: '📎 Mensaje' };
function adjuntoMeta(message) {
  const tipos = lista(message?.attachments).map((a) => (message?.sticker_id && a?.type === 'image' ? '💟 Sticker' : ADJUNTO_META[a?.type] || '📎 Archivo'));
  return [...new Set(tipos)].join(' · ');
}

// Quien activó el nombre de usuario de WhatsApp puede llegar sin número: solo con su identificador
// de negocio (BSUID, «PE.1349…»). Se envía con `recipient` en vez de `to`.
// https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
const BSUID = /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,90}$/;
const contactoWhatsappValido = (c) => /^\d{5,20}$/.test(c) || BSUID.test(c);
const destinoWhatsapp = (contacto) => (BSUID.test(cadena(contacto)) ? { recipient: cadena(contacto) } : { to: cadena(contacto) });

function extraerEventos(body, { facebookPageId, instagramAccountId, whatsappPhoneNumberId } = {}) {
  const eventos = [];
  if (body?.object === 'whatsapp_business_account') {
    if (!whatsappPhoneNumberId) return eventos;
    for (const entry of lista(body.entry)) for (const change of lista(entry?.changes)) {
      const value = change?.value;
      if (!value || cadena(value.metadata?.phone_number_id) !== cadena(whatsappPhoneNumberId)) continue;
      const nombres = new Map(lista(value.contacts).flatMap((c) => {
        const nombre = nombrePerfil(c.profile?.name) || (c.profile?.username ? `@${cadena(c.profile.username)}` : '');
        return [[cadena(c.wa_id), nombre], [cadena(c.user_id), nombre]].filter(([k]) => k);
      }));
      const telefonos = new Map(lista(value.contacts)
        .filter((c) => BSUID.test(cadena(c.user_id)) && /^\d{5,20}$/.test(cadena(c.wa_id)))
        .map((c) => [cadena(c.user_id), cadena(c.wa_id)]));
      const eco = change.field === 'smb_message_echoes';
      if (!eco && change.field !== 'messages') continue;
      for (const message of lista(eco ? value.message_echoes : value.messages)) {
        // Una reacción (👍 sobre un mensaje) no es un mensaje nuevo: ni el bot ni el equipo la contestan.
        if (message?.type === 'reaction') continue;
        const origen = cadena(eco ? message?.to || message?.to_user_id : message?.from || message?.from_user_id);
        // Mantener el teléfono como clave cuando Meta también lo incluye en contacts.
        const contacto = telefonos.get(origen) || origen;
        if (!contactoWhatsappValido(contacto) || !message.id) continue;
        // Lo que el negocio se manda a sí mismo («Mensaje para ti» del WhatsApp Business) no es un chat.
        if (contacto === cadena(value.metadata?.display_phone_number).replace(/\D/g, '')) continue;
        const prueba = !eco && (message.button?.payload || message.interactive?.button_reply?.id || message.interactive?.list_reply?.id) === 'ACOSTA_PRUEBA';
        eventos.push({
          canal: 'whatsapp', cuenta: cadena(whatsappPhoneNumberId), contacto,
          evento: cadena(message.id), texto: prueba ? 'Quiero probar gratis' : textoWhatsapp(message), nombre: !eco ? nombres.get(contacto) || '' : '',
          ...(adjuntoWhatsapp(message) && !textoWhatsapp(message) ? { adjunto: adjuntoWhatsapp(message) } : {}),
          ...(mediaWhatsapp(message) ? { media: mediaWhatsapp(message) } : {}),
          tipo: 'privado', eco, timestamp: fecha(message.timestamp, 's'),
          ...(prueba ? { accion: 'prueba' } : {}),
        });
      }
    }
    return eventos;
  }
  const canal = body?.object === 'page' ? 'facebook' : body?.object === 'instagram' ? 'instagram' : null;
  const propia = canal === 'facebook' ? facebookPageId : instagramAccountId;
  if (!canal || !propia) return eventos;
  for (const entry of lista(body.entry)) {
    if (cadena(entry?.id) !== cadena(propia)) continue;
    for (const messaging of lista(entry.messaging)) {
      const message = messaging?.message;
      const postback = messaging?.postback;
      if (!message && !postback) continue; // delivery, read, reactions, opt-ins
      const eco = message?.is_echo === true;
      const sender = cadena(messaging.sender?.id);
      const recipient = cadena(messaging.recipient?.id);
      if ((!eco && recipient !== cadena(propia)) || (eco && sender !== cadena(propia))) continue;
      const contacto = eco ? recipient : sender;
      if (!contacto || contacto === cadena(propia)) continue;
      // Modern postbacks have mid; older ones have a stable timestamp/payload.
      const id = cadena(message?.mid || postback?.mid) || (postback && messaging.timestamp
        ? `postback-${crypto.createHash('sha256').update(JSON.stringify([propia, contacto, messaging.timestamp, postback.payload])).digest('hex')}` : '');
      if (!id) continue;
      const prueba = !eco && (postback?.payload || message?.quick_reply?.payload) === 'ACOSTA_PRUEBA';
      eventos.push({
        canal, cuenta: cadena(propia), contacto, evento: id,
        texto: prueba ? 'Quiero probar gratis' : cadena(message?.text || postback?.title || postback?.payload).trim(), nombre: '',
        ...(adjuntoMeta(message) ? { adjunto: adjuntoMeta(message) } : {}),
        ...(mediaMeta(message) ? { media: mediaMeta(message) } : {}),
        tipo: 'privado', eco, timestamp: fecha(messaging.timestamp),
        ...(message?.app_id ? { appId: cadena(message.app_id) } : {}),
        ...(prueba ? { accion: 'prueba' } : {}),
      });
    }
    for (const change of lista(entry.changes)) {
      const value = change?.value;
      if (!value) continue;
      if (canal === 'facebook') {
        if (change.field !== 'feed' || value.item !== 'comment' || value.verb !== 'add') continue;
        const contacto = cadena(value.from?.id || value.sender_id);
        const comment = cadena(value.comment_id);
        if (!contacto || contacto === cadena(propia) || !comment) continue;
        eventos.push({
          canal, cuenta: cadena(propia), contacto, evento: `comment-${comment}`,
          comentarioId: comment, texto: cadena(value.message).trim(), nombre: cadena(value.from?.name),
          ...(value.post_id ? { postId: cadena(value.post_id) } : {}),
          tipo: 'comentario', eco: false, timestamp: fecha(value.created_time || entry.time, 's'),
        });
      } else {
        if (change.field !== 'comments') continue; // Live comments require separate handling.
        const contacto = cadena(value.from?.id);
        const comment = cadena(value.id);
        if (!contacto || contacto === cadena(propia) || !comment) continue;
        eventos.push({
          canal, cuenta: cadena(propia), contacto, evento: `comment-${comment}`,
          comentarioId: comment, texto: cadena(value.text).trim(), nombre: cadena(value.from?.username),
          tipo: 'comentario', eco: false, timestamp: fecha(entry.time, 's'),
        });
      }
    }
  }
  return eventos;
}

class MetaError extends Error {
  constructor(message, { permanente = false, ambiguo = false, status = null, code = null } = {}) {
    super(message);
    this.name = 'MetaError';
    this.permanente = permanente;
    this.ambiguo = ambiguo;
    this.status = status;
    this.code = code;
  }
}

function comprobarTexto(canal, texto) {
  const maximo = MAX_TEXT[canal];
  if (!maximo || typeof texto !== 'string' || !texto.trim()) throw new MetaError('El mensaje está vacío o el canal no es válido.', { permanente: true });
  // Conservative UTF-8 byte limit on Instagram; do not split multi-byte text.
  const longitud = canal === 'instagram' ? Buffer.byteLength(texto, 'utf8') : texto.length;
  if (longitud > maximo) throw new MetaError(`El texto supera el límite de ${maximo} del canal.`, { permanente: true });
}

async function enviar(evento, texto, { token, version = 'v25.0', facebookPageId, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  comprobarTexto(evento?.canal, texto);
  if (!token || !/^v\d+\.\d+$/.test(version)) throw new MetaError('Falta configurar el token o la versión de Meta.', { permanente: true });
  const segmento = (id) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_:.-]{1,150}$/.test(id)) throw new MetaError('El identificador del destinatario no es válido.', { permanente: true });
    return encodeURIComponent(id);
  };
  let endpoint; let payload;
  if (evento.tipo === 'comentario') {
    if (evento.canal === 'whatsapp') throw new MetaError('WhatsApp no admite comentarios.', { permanente: true });
    endpoint = `${segmento(evento.comentarioId)}/${evento.canal === 'instagram' ? 'replies' : 'comments'}`;
    payload = { message: texto };
  } else if (evento.tipo === 'respuesta_privada') {
    // Respuesta privada de Meta: un mensaje directo dirigido al comentario, no al usuario.
    if (evento.canal === 'whatsapp') throw new MetaError('WhatsApp no admite comentarios.', { permanente: true });
    endpoint = `${segmento(evento.canal === 'instagram' ? facebookPageId : evento.cuenta)}/messages`;
    payload = { recipient: { comment_id: evento.comentarioId }, message: { text: texto } };
    segmento(evento.comentarioId);
  } else if (evento.canal === 'whatsapp') {
    endpoint = `${segmento(evento.cuenta)}/messages`;
    payload = { messaging_product: 'whatsapp', recipient_type: 'individual', ...destinoWhatsapp(evento.contacto), type: 'text', text: { preview_url: true, body: texto },
      ...(evento.citaId ? { context: { message_id: cadena(evento.citaId) } } : {}) };
    segmento(evento.contacto);
  } else {
    const cuenta = evento.canal === 'instagram' ? facebookPageId : evento.cuenta;
    endpoint = `${segmento(cuenta)}/messages`;
    payload = {
      recipient: { id: evento.contacto }, message: { text: texto, ...(evento.citaId ? { reply_to: { mid: cadena(evento.citaId) } } : {}) },
      ...(evento.canal === 'facebook' ? { messaging_type: 'RESPONSE' } : {}),
    };
    segmento(evento.contacto);
  }
  let response; let body;
  try {
    response = await fetchImpl(`${GRAPH}/${version}/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json().catch(() => null);
  } catch {
    // A timeout can occur after Meta accepted the POST. A blind retry can send
    // it twice, so the worker must leave this for a human to reconcile.
    throw new MetaError('No se pudo confirmar el envío a Meta.', { ambiguo: true });
  }
  if (!response.ok || body?.error) {
    const code = Number(body?.error?.code) || null;
    const ambiguo = response.status >= 500;
    const transitorio = response.status === 429 || body?.error?.is_transient === true || [1, 2, 4, 17, 32, 613].includes(code);
    throw new MetaError(`Meta rechazó el envío (HTTP ${response.status}${code ? `, código ${code}` : ''}).`, {
      status: response.status, code, ambiguo, permanente: !ambiguo && !transitorio,
    });
  }
  const id = cadena(body?.messages?.[0]?.id || body?.message_id || body?.id);
  if (!id) throw new MetaError('Meta respondió sin identificador de envío.', { ambiguo: true, status: response.status });
  return id;
}

/**
 * El texto de la publicación donde se comentó, para que el bot sepa de qué producto hablar
 * («Comenta SKILL…» en el reel de Turnitin = Humanizador). Si falla, devuelve '' y el bot
 * responde sin ese contexto: nunca bloquea la respuesta.
 */
async function publicacion(evento, { token, version = 'v25.0', fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const instagram = evento?.canal === 'instagram';
  const id = instagram ? evento?.comentarioId : evento?.postId;
  if (!token || typeof id !== 'string' || !/^[a-zA-Z0-9_]{1,150}$/.test(id) || !/^v\d+\.\d+$/.test(version)) return '';
  const campos = instagram ? 'media{caption}' : 'message';
  try {
    const response = await fetchImpl(`${GRAPH}/${version}/${encodeURIComponent(id)}?fields=${encodeURIComponent(campos)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return '';
    const body = await response.json();
    return cadena(instagram ? body?.media?.caption : body?.message).slice(0, 1500);
  } catch {
    return '';
  }
}

/**
 * El video de un post de Facebook (reel o video subido), para transcribir qué se dice en él.
 * Devuelve `null` si el post no tiene video; si Meta falla, lanza MetaError para reintentar después.
 */
async function videoDelPost(postId, { token, version = 'v25.0', fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!token || typeof postId !== 'string' || !/^\d+(?:_\d+)?$/.test(postId) || !/^v\d+\.\d+$/.test(version)) return null;
  const pedir = async (id, campos) => {
    const response = await fetchImpl(`${GRAPH}/${version}/${id}?fields=${encodeURIComponent(campos)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new MetaError(body?.error?.message || 'Meta no devolvió el video.', { status: response.status, code: body?.error?.code ?? null });
    return body;
  };
  const post = await pedir(postId, 'attachments{media_type,target{id},subattachments{media_type,target{id}}}');
  const adjuntos = lista(post?.attachments?.data).flatMap((a) => [a, ...lista(a?.subattachments?.data)]);
  const id = cadena(adjuntos.find((a) => a?.media_type === 'video' && /^\d+$/.test(cadena(a?.target?.id)))?.target?.id);
  if (!id) return null;
  const video = await pedir(id, 'source,length');
  const url = cadena(video?.source);
  return /^https:\/\//.test(url) ? { id, url, segundos: Number(video?.length) || 0 } : null;
}

/**
 * Comentarios recientes de la página de Facebook, leídos por la API. Con acceso estándar Meta no
 * manda el webhook `feed` de quien no tiene rol en la app (ni dice quién comentó), así que se
 * revisan los últimos posts. El evento usa la misma clave que el webhook (`comment-<id>`): si un
 * día llegan los dos, el comentario se atiende una sola vez.
 */
async function comentariosRecientes({ token, version = 'v25.0', facebookPageId, desde, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const pagina = cadena(facebookPageId);
  if (!token || !/^\d+$/.test(pagina) || !/^v\d+\.\d+$/.test(version)) return [];
  const campos = 'id,comments.order(reverse_chronological).limit(25){id,message,created_time,can_reply_privately,from}';
  const response = await fetchImpl(`${GRAPH}/${version}/${pagina}/posts?fields=${encodeURIComponent(campos)}&limit=25`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new MetaError(body?.error?.message || 'Meta no devolvió los comentarios.', { status: response.status, code: body?.error?.code ?? null });
  const limite = desde instanceof Date ? desde.getTime() : 0;
  const eventos = [];
  for (const post of lista(body?.data)) {
    for (const c of lista(post?.comments?.data)) {
      const id = cadena(c?.id);
      const texto = cadena(c?.message).trim();
      const momento = new Date(cadena(c?.created_time).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')).getTime();
      // Sin respuesta privada posible (ya contestado o vencido), de la propia página o sin texto: nada que hacer.
      if (!id || !texto || c.can_reply_privately !== true || !Number.isFinite(momento) || momento < limite) continue;
      const autor = cadena(c.from?.id);
      if (autor === pagina) continue;
      eventos.push({
        canal: 'facebook', cuenta: pagina, contacto: autor || `comentario-${id}`, evento: `comment-${id}`,
        comentarioId: id, texto, nombre: cadena(c.from?.name), postId: cadena(post.id),
        tipo: 'comentario', eco: false, timestamp: new Date(momento).toISOString(),
      });
    }
  }
  return eventos;
}

/**
 * Mensajes recientes de Messenger, leídos por la API. Con acceso estándar Meta tampoco manda el
 * webhook `messages` de quien no tiene rol en la app. Devuelve los mismos eventos que el webhook
 * (clave = `mid`), así que si un día llegan los dos el mensaje se atiende una sola vez.
 * - Del cliente: solo los que van después de la última palabra de la página (si ya se le contestó, nada).
 * - De la página: como eco, solo los de los últimos `ecoMs` (alguien del equipo escribiendo desde Meta
 *   pausa al bot, como con el webhook; los envíos del propio bot se reconocen por su ID). La respuesta
 *   privada a un comentario y la nota automática que Meta pone con ella no cuentan como equipo: el texto
 *   de esa respuesta va en `previo`, para que el bot sepa qué se le dijo.
 */
async function mensajesRecientes({ token, version = 'v25.0', facebookPageId, desde, ahora = Date.now(), ecoMs = 600000, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const pagina = cadena(facebookPageId);
  if (!token || !/^\d+$/.test(pagina) || !/^v\d+\.\d+$/.test(version)) return [];
  const campos = 'updated_time,participants,messages.limit(10){id,message,from,created_time,tags}';
  const response = await fetchImpl(`${GRAPH}/${version}/${pagina}/conversations?platform=messenger&fields=${encodeURIComponent(campos)}&limit=25`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new MetaError(body?.error?.message || 'Meta no devolvió los mensajes.', { status: response.status, code: body?.error?.code ?? null });
  const limite = desde instanceof Date ? desde.getTime() : 0;
  const momento = (valor) => new Date(cadena(valor).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')).getTime();
  const etiquetas = (m) => lista(m?.tags?.data).map((x) => cadena(x?.name));
  const eventos = [];
  for (const conv of lista(body?.data)) {
    if (!(momento(conv?.updated_time) >= limite)) continue;
    const contacto = lista(conv?.participants?.data).map((p) => cadena(p?.id)).find((id) => id && id !== pagina);
    if (!contacto) continue;
    const mensajes = lista(conv?.messages?.data)
      .map((m) => ({ m, at: momento(m?.created_time), propio: cadena(m?.from?.id) === pagina }))
      .filter((x) => cadena(x.m?.id) && Number.isFinite(x.at))
      .sort((a, b) => b.at - a.at);
    const privadas = mensajes.filter((x) => x.propio && etiquetas(x.m).includes('source:pages:private_reply'));
    // La nota «Estás respondiendo el comentario…» sale en el mismo segundo que la respuesta privada.
    const delComentario = (x) => privadas.some((p) => Math.abs(p.at - x.at) < 5000);
    const previo = cadena(privadas[0]?.m?.message).trim();
    // Su ID es el `metaId` del comentario contestado: con él se sabe de qué publicación (y video) viene.
    const previoId = cadena(privadas[0]?.m?.id);
    const delCliente = [];
    for (const x of mensajes) {
      if (x.propio) {
        if (delComentario(x)) break;
        if (ahora - x.at <= ecoMs) eventos.push({ canal: 'facebook', cuenta: pagina, contacto, evento: cadena(x.m.id), texto: cadena(x.m.message).trim(), nombre: '', tipo: 'privado', eco: true, timestamp: new Date(x.at).toISOString() });
        else break;
        continue;
      }
      if (eventos.some((e) => e.contacto === contacto && e.eco)) break; // el cliente escribió antes de que el equipo contestara
      if (x.at >= limite) delCliente.push(x);
    }
    for (const x of delCliente.reverse()) {
      eventos.push({
        canal: 'facebook', cuenta: pagina, contacto, evento: cadena(x.m.id), texto: cadena(x.m.message).trim(),
        nombre: cadena(x.m.from?.name), tipo: 'privado', eco: false, timestamp: new Date(x.at).toISOString(),
        ...(previo ? { previo, ...(previoId ? { previoId } : {}) } : {}),
      });
    }
  }
  return eventos;
}

// Solo servidores de archivos de Meta: la dirección viene del webhook y no se sigue a otro sitio.
const HOST_META = /(^|\.)(fbcdn\.net|fbsbx\.com|cdninstagram\.com|whatsapp\.net|facebook\.com)$/i;
const MAX_MEDIA = 100 * 1024 * 1024;
/**
 * Descarga un archivo que mandó el cliente. WhatsApp: pide a Meta la dirección del id y lo baja
 * con el token. Messenger/Instagram: baja la dirección del webhook (caduca a los pocos días).
 * Devuelve la respuesta de fetch (para pasarla tal cual) o lanza MetaError.
 */
async function descargarMedia(media, { canal, token, version = 'v25.0', fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  let url = cadena(media?.url);
  let mime = cadena(media?.mime);
  const cabeceras = {};
  if (canal === 'whatsapp') {
    const id = cadena(media?.id);
    if (!token || !/^\d{1,40}$/.test(id) || !/^v\d+\.\d+$/.test(version)) throw new MetaError('Archivo no disponible.', { permanente: true });
    const r = await fetchImpl(`${GRAPH}/${version}/${id}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    const b = await r.json().catch(() => null);
    if (!r.ok || !b?.url) throw new MetaError('Meta ya no tiene este archivo (WhatsApp los guarda unos 30 días).', { status: r.status, permanente: true });
    url = cadena(b.url); mime = cadena(b.mime_type) || mime;
    cabeceras.Authorization = `Bearer ${token}`;
  }
  let host = '';
  try { const u = new URL(url); host = u.protocol === 'https:' ? u.hostname : ''; } catch { host = ''; }
  if (!HOST_META.test(host)) throw new MetaError('Archivo no disponible.', { permanente: true });
  const r = await fetchImpl(url, { headers: cabeceras, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok || !r.body) throw new MetaError('El archivo ya caducó en Meta.', { status: r.status, permanente: true });
  const largo = Number(r.headers.get('content-length'));
  if (largo > MAX_MEDIA) throw new MetaError('El archivo es demasiado grande.', { permanente: true });
  return { respuesta: r, mime: mime || r.headers.get('content-type') || 'application/octet-stream', largo: Number.isFinite(largo) && largo > 0 ? largo : null };
}

// ── Enviar archivos y plantillas desde la app (11-dic-2026) ─────────────────
const tipoDeMime = (mime) => /^image\/(jpeg|png)$/.test(mime) ? 'image' : /^video\/(mp4|3gpp)$/.test(mime) ? 'video'
  : /^audio\//.test(mime) ? 'audio' : 'document';

async function graph(metodo, ruta, { token, version = 'v25.0', fetchImpl = fetch, timeoutMs = 60000, json, form } = {}) {
  if (!token || !/^v\d+\.\d+$/.test(version)) throw new MetaError('Falta configurar el token o la versión de Meta.', { permanente: true });
  let r; let b;
  try {
    r = await fetchImpl(`${GRAPH}/${version}/${ruta}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      ...(json ? { body: JSON.stringify(json) } : form ? { body: form } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    b = await r.json().catch(() => null);
  } catch {
    throw new MetaError('No se pudo confirmar el envío a Meta.', { ambiguo: true });
  }
  if (!r.ok || b?.error) {
    const detalle = cadena(b?.error?.error_user_msg || b?.error?.message).slice(0, 160);
    throw new MetaError(`Meta rechazó el pedido (HTTP ${r.status}${detalle ? `: ${detalle}` : ''}).`, { status: r.status, code: Number(b?.error?.code) || null, permanente: true });
  }
  return b;
}

/**
 * Envía un archivo (foto, video, audio o documento). WhatsApp: lo sube a Meta y manda el id.
 * Messenger: lo manda en la misma petición. Instagram no se ofrece (no está probado).
 * Devuelve { metaId, tipo, mediaId } (mediaId solo en WhatsApp, para poder verlo después).
 */
async function enviarArchivo(evento, { bytes, mime, nombre, texto = '' }, opciones = {}) {
  const tipo = tipoDeMime(cadena(mime));
  const archivo = new Blob([bytes], { type: cadena(mime) || 'application/octet-stream' });
  const segmento = (id) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_:.-]{1,150}$/.test(id)) throw new MetaError('El identificador del destinatario no es válido.', { permanente: true });
    return encodeURIComponent(id);
  };
  if (evento.canal === 'whatsapp') {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', cadena(mime) || 'application/octet-stream');
    form.append('file', archivo, cadena(nombre) || 'archivo');
    const subido = await graph('POST', `${segmento(evento.cuenta)}/media`, { ...opciones, form });
    const mediaId = cadena(subido?.id);
    if (!mediaId) throw new MetaError('Meta no devolvió el archivo subido.', { permanente: true });
    const contenido = { id: mediaId, ...(texto && tipo !== 'audio' ? { caption: texto.slice(0, 1000) } : {}), ...(tipo === 'document' && nombre ? { filename: cadena(nombre).slice(0, 200) } : {}) };
    const b = await graph('POST', `${segmento(evento.cuenta)}/messages`, { ...opciones, json: {
      messaging_product: 'whatsapp', recipient_type: 'individual', ...destinoWhatsapp(segmento(evento.contacto) && evento.contacto), type: tipo, [tipo]: contenido,
    } });
    const metaId = cadena(b?.messages?.[0]?.id);
    if (!metaId) throw new MetaError('Meta respondió sin identificador de envío.', { ambiguo: true });
    return { metaId, tipo, mediaId };
  }
  if (evento.canal !== 'facebook') throw new MetaError('En Instagram todavía no se pueden enviar archivos desde la app.', { permanente: true });
  const form = new FormData();
  form.append('recipient', JSON.stringify({ id: segmento(evento.contacto) }));
  form.append('messaging_type', 'RESPONSE');
  form.append('message', JSON.stringify({ attachment: { type: tipo === 'document' ? 'file' : tipo, payload: { is_reusable: false } } }));
  form.append('filedata', archivo, cadena(nombre) || 'archivo');
  const b = await graph('POST', `${segmento(evento.cuenta)}/messages`, { ...opciones, form });
  const metaId = cadena(b?.message_id);
  if (!metaId) throw new MetaError('Meta respondió sin identificador de envío.', { ambiguo: true });
  if (texto) await enviar({ ...evento, tipo: 'privado' }, texto, opciones);
  return { metaId, tipo, mediaId: null };
}

/** Plantillas aprobadas de la cuenta de WhatsApp: las únicas que se pueden mandar pasadas 24 h. */
async function plantillas({ waba, ...opciones }) {
  if (!/^\d+$/.test(cadena(waba))) throw new MetaError('Falta configurar la cuenta de WhatsApp (SOCIAL_META_WHATSAPP_WABA_ID).', { permanente: true });
  const b = await graph('GET', `${waba}/message_templates?status=APPROVED&limit=100&fields=name,language,status,category,components`, opciones);
  return lista(b?.data).filter((t) => t.status === 'APPROVED').map((t) => {
    const cuerpo = cadena(lista(t.components).find((c) => c?.type === 'BODY')?.text);
    return { nombre: cadena(t.name), idioma: cadena(t.language), categoria: cadena(t.category), texto: cuerpo, variables: (cuerpo.match(/\{\{\d+\}\}/g) || []).length };
  });
}

async function enviarPlantilla(evento, { nombre, idioma, variables = [] }, opciones = {}) {
  if (evento.canal !== 'whatsapp') throw new MetaError('Las plantillas son solo de WhatsApp.', { permanente: true });
  if (!/^[a-z0-9_]{1,512}$/.test(cadena(nombre)) || !/^[a-zA-Z_]{2,10}$/.test(cadena(idioma))) throw new MetaError('Plantilla no válida.', { permanente: true });
  const b = await graph('POST', `${encodeURIComponent(evento.cuenta)}/messages`, { ...opciones, json: {
    messaging_product: 'whatsapp', ...destinoWhatsapp(evento.contacto), type: 'template',
    template: { name: nombre, language: { code: idioma },
      ...(variables.length ? { components: [{ type: 'body', parameters: variables.map((v) => ({ type: 'text', text: cadena(v).slice(0, 500) })) }] } : {}) },
  } });
  const metaId = cadena(b?.messages?.[0]?.id);
  if (!metaId) throw new MetaError('Meta respondió sin identificador de envío.', { ambiguo: true });
  return metaId;
}

module.exports = { enviarArchivo, plantillas, enviarPlantilla, tipoDeMime, descargarMedia, firmaValida, extraerEventos, extraerContactos, enviar, publicacion, videoDelPost, comentariosRecientes, mensajesRecientes, MetaError, MAX_TEXT, ventanaAbierta };
