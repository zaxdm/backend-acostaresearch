'use strict';
const express = require('express');
const { Router } = express;
const { z } = require('zod');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const meta = require('./social.meta');
const env = require('../../config/env');
const db = require('../../lib/prisma');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const { ROLES } = require('../../config/constants');
const validate = require('../../middlewares/validate');
const asyncHandler = require('../../shared/http/asyncHandler');
const { ok } = require('../../shared/http/apiResponse');
const { NotFoundError, ConflictError, ValidationError } = require('../../shared/errors/AppError');
const { hash, sugerir } = require('./social.service');
const { ventana } = require('./social.worker');
const params = z.object({ id: z.string().uuid() });
const router = Router();
router.use(authenticate, authorize(ROLES.ADMIN));
router.use(require('./social.devices'));
const { pagina, cursorValido } = require('./social.inbox');
const directo = require('./social.live').crearCanal({ db, logger: require('../../config/logger') });
router.get('/eventos', directo.conectar);
// Meta admite una sola respuesta privada por comentario y solo durante 7 días.
const SIETE_DIAS = 7 * 86400000;
const RESPONDIDO = ['PENDIENTE', 'PROCESANDO', 'LISTO', 'ENVIANDO', 'ENVIADO', 'INCIERTO'];
const sobreComentarioAdmin = (evento) => ['comentario', 'respuesta_privada'].includes(evento?.tipo);
function comentarioVigente(evento, ahora) {
  const fecha = new Date(evento?.timestamp);
  return !Number.isNaN(fecha.getTime()) && ahora - fecha < SIETE_DIAS;
}
const resumen = { id: true, clave: true, canal: true, cuenta: true, contacto: true, nombre: true, humano: true, noLeidos: true, ultimoMensajeAt: true, ultimoDelClienteAt: true, humanoHasta: true, resultado: true, resultadoProducto: true };
// Si nadie del equipo vuelve a escribir en este tiempo, la conversación regresa al bot.
const TURNO_EQUIPO_MS = 2 * 3600000;
// «Siempre» (el equipo se queda con el chat hasta devolverlo) se guarda como una fecha muy lejana,
// para no confundirlo con el null de cuando el bot pasa el chat al equipo.
const SIEMPRE = new Date('2099-12-31T00:00:00Z');
const turnoEquipo = (antes) => (antes && new Date(antes) >= SIEMPRE ? SIEMPRE : new Date(Date.now() + TURNO_EQUIPO_MS));
const PRODUCTOS = ['Humanizador Académico', 'Método de Tesis', 'Artículo científico', 'Revisión sistemática', 'TSP', 'Informe', 'Asesoría', 'Otro'];
function canal(canal, variables) { return { canal, configurado: variables.every((v) => Boolean(env[v])), faltan: variables.filter((v) => !env[v]) }; }
async function buscar(id, tx = db) {
  const c = await tx.socialConversacion.findUnique({ where: { id } });
  if (!c || !['instagram', 'facebook', 'whatsapp'].includes(c.canal)) throw new NotFoundError('Conversación no encontrada.');
  return c;
}
router.get('/estado', asyncHandler(async (_req, res) => {
  const activo = env.SOCIAL_META_ENABLED;
  // El aviso de fallos solo cuenta los de los últimos 7 días: los viejos ya se atendieron
  // o ya no se pueden responder, y siguen marcados con ⚠ en su conversación.
  const recientes = { gte: new Date(Date.now() - SIETE_DIAS) };
  const cola = activo ? {
    pendientes: await db.socialTrabajo.count({ where: { estado: { in: ['PENDIENTE', 'PROCESANDO', 'LISTO', 'ENVIANDO'] } } }),
    inciertos: await db.socialTrabajo.count({ where: { estado: 'INCIERTO', updatedAt: recientes } }),
    errores: await db.socialTrabajo.count({ where: { estado: 'ERROR', updatedAt: recientes } }),
  } : { pendientes: 0, inciertos: 0, errores: 0 };
  // Conversaciones con mensajes sin leer, por canal: los números de los filtros de la bandeja.
  const porAtender = Object.fromEntries(await Promise.all(['instagram', 'facebook', 'whatsapp'].map(async (canal) => (
    [canal, await db.socialConversacion.count({ where: { canal, noLeidos: { gt: 0 } } })]))));
  return ok(res, {
    porAtender,
    activo, webhookUrl: `${env.apiPublicUrl}${env.API_PREFIX}/social-bot/webhook`,
    ia: env.SOCIAL_BOT_ENABLED && Boolean(env.SOCIAL_BOT_API_KEY || env.SOCIAL_BOT_ANTHROPIC_KEY), pruebas: Boolean(env.SOCIAL_BOT_ENABLED && env.SOCIAL_BOT_TRIAL_PRODUCT), cola,
    canales: [
      canal('facebook', ['SOCIAL_META_APP_SECRET', 'SOCIAL_META_VERIFY_TOKEN', 'SOCIAL_META_FACEBOOK_PAGE_ID', 'SOCIAL_META_PAGE_TOKEN']),
      canal('instagram', ['SOCIAL_META_APP_SECRET', 'SOCIAL_META_VERIFY_TOKEN', 'SOCIAL_META_FACEBOOK_PAGE_ID', 'SOCIAL_META_INSTAGRAM_ID', 'SOCIAL_META_PAGE_TOKEN']),
      canal('whatsapp', ['SOCIAL_META_APP_SECRET', 'SOCIAL_META_VERIFY_TOKEN', 'SOCIAL_META_WHATSAPP_ID', 'SOCIAL_META_WHATSAPP_TOKEN']),
    ],
  });
}));
router.get('/conversaciones', validate({ query: z.object({
  canal: z.enum(['instagram', 'facebook', 'whatsapp']).optional(),
  humano: z.enum(['true', 'false']).optional(), busqueda: z.string().trim().max(120).optional(),
  limite: z.coerce.number().int().min(1).max(100).optional(),
  antes: z.string().max(300).refine(cursorValido, 'Cursor inválido.').optional(),
}) }), asyncHandler(async (req, res) => {
  const q = req.query;
  if (q.limite) return ok(res, await pagina(db, q, resumen));
  const lista = await db.socialConversacion.findMany({ where: {
    canal: q.canal || { in: ['instagram', 'facebook', 'whatsapp'] },
    ...(q.humano ? { humano: q.humano === 'true' } : {}),
    ...(q.busqueda ? { OR: [{ nombre: { contains: q.busqueda } }, { contacto: { contains: q.busqueda } }] } : {}),
  }, orderBy: { ultimoMensajeAt: 'desc' }, take: 100,
  select: { ...resumen, trabajos: { where: { OR: [{ estado: { not: 'IGNORADO' } }, { autor: 'CLIENTE' }] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { autor: true, texto: true, respuesta: true, estado: true } } },
  });
  return ok(res, lista.map(({ clave: _clave, trabajos, ...c }) => ({ ...c, ultimo: trabajos[0] ? { texto: trabajos[0].respuesta || trabajos[0].texto, autor: trabajos[0].respuesta ? 'BOT' : trabajos[0].autor } : null })));
}));
// Resumen sin marcar como leído: mantiene correctas las filas ya paginadas ante cambios de otro panel.
router.get('/conversaciones/:id/resumen', validate({ params }), asyncHandler(async (req, res) => {
  const c = await db.socialConversacion.findUnique({ where: { id: req.params.id }, select: resumen });
  if (!c || !['instagram', 'facebook', 'whatsapp'].includes(c.canal)) throw new NotFoundError('Conversación no encontrada.');
  const t = await db.socialTrabajo.findFirst({ where: { conversacionId: c.id, OR: [{ estado: { not: 'IGNORADO' } }, { autor: 'CLIENTE' }] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { autor: true, texto: true, respuesta: true, estado: true } });
  const { clave: _clave, ...vista } = c;
  return ok(res, { ...vista, ultimo: t ? { texto: (t.respuesta || t.texto).slice(0, 240), autor: t.respuesta ? 'BOT' : t.autor, envio: t.estado } : null });
}));
router.get('/conversaciones/:id', validate({ params }), asyncHandler(async (req, res) => {
  const c = await buscar(req.params.id);
  const trabajos = await db.socialTrabajo.findMany({ where: { conversacionId: c.id, OR: [{ estado: { not: 'IGNORADO' } }, { autor: 'CLIENTE' }] }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 100 });
  const privados = new Set(trabajos.filter((t) => t.autor === 'ADMIN' && t.evento?.tipo === 'respuesta_privada' && RESPONDIDO.includes(t.estado)).map((t) => t.evento.comentarioId));
  const ahora = new Date();
  const mensajes = trabajos.reverse().flatMap((t) => {
    const comentario = t.autor === 'CLIENTE' && t.evento?.tipo === 'comentario' && c.canal !== 'whatsapp'
      ? { vigente: comentarioVigente(t.evento, ahora), privado: privados.has(t.evento.comentarioId) } : null;
    const media = t.evento?.media;
    const adjunto = media ? { tipo: media.tipo, nombre: media.nombre || null, mime: media.mime || null } : null;
    const cita = t.evento?.cita ? { texto: t.evento.cita } : null;
    const privado = !comentario && t.evento?.tipo === 'privado';
    const salida = [{ id: t.id, autor: t.autor, texto: t.texto, envio: t.autor === 'CLIENTE' ? 'RECIBIDO' : t.estado, createdAt: t.createdAt, error: t.error, comentario, adjunto, cita,
      citable: privado && Boolean(t.autor === 'CLIENTE' ? t.evento?.evento : t.metaId) }];
    if (t.respuesta && t.autor === 'CLIENTE') salida.push({ id: `${t.id}-bot`, autor: 'BOT', texto: t.respuesta, envio: t.estado, createdAt: t.updatedAt, error: t.error, citable: privado && Boolean(t.metaId) });
    return salida;
  });
  // No descartar mensajes que llegaron entre la lectura y el marcado como leído.
  if (c.noLeidos > 0) await db.socialConversacion.updateMany({ where: { id: c.id, ultimoMensajeAt: c.ultimoMensajeAt, noLeidos: c.noLeidos }, data: { noLeidos: 0 } });
  const prueba = await db.socialPrueba.findUnique({ where: { contacto: c.clave }, select: { url: true, expiresAt: true } });
  const vista = Object.fromEntries(Object.keys(resumen).filter((k) => k !== 'clave').map((k) => [k, c[k]]));
  return ok(res, { ...vista, ventanaAbierta: Boolean(ventana(c.ultimoDelClienteAt, new Date())), mensajes, prueba });
}));
// El archivo que mandó el cliente (foto, documento, audio…), bajado de Meta en el momento.
router.get('/conversaciones/:id/adjunto/:trabajo', validate({ params: params.extend({ trabajo: z.string().uuid() }) }), asyncHandler(async (req, res) => {
  const c = await buscar(req.params.id);
  const t = await db.socialTrabajo.findFirst({ where: { id: req.params.trabajo, conversacionId: c.id }, select: { evento: true } });
  if (!t?.evento?.media) throw new NotFoundError('Este mensaje no tiene archivo.');
  let archivo;
  try {
    archivo = await meta.descargarMedia(t.evento.media, {
      canal: c.canal, version: env.SOCIAL_META_API_VERSION,
      token: c.canal === 'whatsapp' ? env.SOCIAL_META_WHATSAPP_TOKEN : env.SOCIAL_META_PAGE_TOKEN,
    });
  } catch (e) {
    if (e instanceof meta.MetaError) throw new NotFoundError(e.message);
    throw e;
  }
  const nombre = (t.evento.media.nombre || `archivo-${req.params.trabajo.slice(0, 8)}`).replace(/[^\w.\- ()áéíóúñÁÉÍÓÚÑ]/g, '_');
  res.setHeader('Content-Type', archivo.mime);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (archivo.largo) res.setHeader('Content-Length', String(archivo.largo));
  await pipeline(Readable.fromWeb(archivo.respuesta.body), res);
}));
router.patch('/conversaciones/:id/modo', validate({ params, body: z.object({ humano: z.boolean(), siempre: z.boolean().optional() }).strict() }), asyncHandler(async (req, res) => {
  await buscar(req.params.id);
  await db.socialConversacion.update({ where: { id: req.params.id }, data: { humano: req.body.humano, humanoHasta: !req.body.humano ? null : req.body.siempre ? SIEMPRE : new Date(Date.now() + TURNO_EQUIPO_MS), revision: { increment: 1 }, lease: null, busyUntil: null } });
  return ok(res, { humano: req.body.humano, siempre: Boolean(req.body.humano && req.body.siempre) });
}));
router.patch('/conversaciones/:id/resultado', validate({ params, body: z.object({
  resultado: z.enum(['COMPRO', 'NO_COMPRO']).nullable(),
  producto: z.enum(PRODUCTOS).optional(),
}).strict().refine((b) => b.resultado === 'COMPRO' ? Boolean(b.producto) : !b.producto, { message: 'Indica qué producto compró.' }) }), asyncHandler(async (req, res) => {
  await buscar(req.params.id);
  const { resultado, producto } = req.body;
  await db.socialConversacion.update({ where: { id: req.params.id }, data: {
    resultado, resultadoProducto: resultado === 'COMPRO' ? producto : null, resultadoAt: resultado ? new Date() : null,
  } });
  return ok(res, { resultado, resultadoProducto: resultado === 'COMPRO' ? producto : null });
}));
// El mensaje que se cita: su id en Meta y un trozo de su texto para mostrarlo en la app.
async function citaDe(tx, conversacionId, citar) {
  const bot = citar.endsWith('-bot');
  const t = await tx.socialTrabajo.findFirst({ where: { id: citar.slice(0, 36), conversacionId } });
  const citaId = !t ? null : bot ? t.metaId : t.autor === 'CLIENTE' ? t.evento?.evento : t.metaId;
  if (!citaId || t.evento?.tipo !== 'privado') throw new NotFoundError('No se puede citar ese mensaje.');
  const texto = bot ? t.respuesta : t.texto;
  return { citaId, cita: String(texto || '').slice(0, 200) };
}
// Lo que se envía sin pasar por la cola (archivos y plantillas) se guarda ya como ENVIADO.
async function registrarEnviado(c, { texto, metaId, extra = {} }) {
  await db.$transaction(async (tx) => {
    await tx.socialConversacion.updateMany({ where: { id: c.id, humano: false }, data: { humano: true, revision: { increment: 1 } } });
    const actual = await tx.socialConversacion.findUnique({ where: { id: c.id } });
    const historial = [...(Array.isArray(actual.historial) ? actual.historial : []), { rol: 'asistente', texto }].slice(-20);
    const actualizado = await tx.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: turnoEquipo(actual.humanoHasta), noLeidos: 0, lease: null, busyUntil: null, ultimoMensajeAt: new Date(), historial } });
    const evento = randomUUID();
    await tx.socialTrabajo.create({ data: {
      clave: hash('admin', evento), conversacionId: c.id, autor: 'ADMIN', texto, revision: actualizado.revision, estado: 'ENVIADO', metaId,
      evento: { canal: c.canal, cuenta: c.cuenta, contacto: c.contacto, evento, texto, eco: false, tipo: 'privado', timestamp: new Date().toISOString(), ...extra },
    } });
  });
}
const metaConfig = (canal) => ({
  token: canal === 'whatsapp' ? env.SOCIAL_META_WHATSAPP_TOKEN : env.SOCIAL_META_PAGE_TOKEN,
  version: env.SOCIAL_META_API_VERSION, facebookPageId: env.SOCIAL_META_FACEBOOK_PAGE_ID,
});
const deMeta = async (promesa) => {
  try { return await promesa; } catch (e) {
    if (e instanceof meta.MetaError) throw new ConflictError(e.message);
    throw e;
  }
};
const ETIQUETA = { image: '📷 Foto', video: '🎥 Video', audio: '🎵 Audio', document: '📄 Documento' };

// Enviar un archivo: el cuerpo son los bytes; nombre, tipo y texto van en la dirección.
router.post('/conversaciones/:id/archivo', express.raw({ type: () => true, limit: '16mb' }), validate({ params, query: z.object({
  nombre: z.string().trim().min(1).max(200), mime: z.string().trim().min(3).max(120), texto: z.string().max(1000).optional(),
}) }), asyncHandler(async (req, res) => {
  if (!env.SOCIAL_META_ENABLED) throw new ConflictError('La conexión directa con Meta está apagada.');
  const c = await buscar(req.params.id);
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new ValidationError('No llegó el archivo.');
  if (!ventana(c.ultimoDelClienteAt, new Date())) throw new ConflictError('No hay una conversación privada abierta en las últimas 24 horas.');
  const { nombre, mime } = req.query;
  const texto = (req.query.texto || '').trim();
  const enviado = await deMeta(meta.enviarArchivo({ canal: c.canal, cuenta: c.cuenta, contacto: c.contacto }, { bytes: req.body, mime, nombre, texto }, metaConfig(c.canal)));
  const rotulo = `${ETIQUETA[enviado.tipo]}${enviado.tipo === 'document' ? `: ${nombre}` : ''}`;
  await registrarEnviado(c, {
    texto: texto ? `${rotulo}\n${texto}` : rotulo, metaId: enviado.metaId,
    extra: enviado.mediaId ? { media: { id: enviado.mediaId, tipo: enviado.tipo, mime, nombre } } : {},
  });
  return ok(res, { estado: 'enviado' });
}));

router.post('/conversaciones/:id/sugerir', validate({ params }), asyncHandler(async (req, res) => {
  const c = await buscar(req.params.id);
  return ok(res, { texto: await sugerir(c.id) });
}));

router.get('/plantillas', asyncHandler(async (_req, res) => ok(res, await deMeta(meta.plantillas({ ...metaConfig('whatsapp'), waba: env.SOCIAL_META_WHATSAPP_WABA_ID })))));
router.post('/conversaciones/:id/plantilla', validate({ params, body: z.object({
  nombre: z.string().regex(/^[a-z0-9_]{1,512}$/), idioma: z.string().regex(/^[a-zA-Z_]{2,10}$/),
  variables: z.array(z.string().trim().min(1).max(500)).max(10).default([]),
}).strict() }), asyncHandler(async (req, res) => {
  if (!env.SOCIAL_META_ENABLED) throw new ConflictError('La conexión directa con Meta está apagada.');
  const c = await buscar(req.params.id);
  if (c.canal !== 'whatsapp') throw new ConflictError('Las plantillas son solo de WhatsApp.');
  const lista = await deMeta(meta.plantillas({ ...metaConfig('whatsapp'), waba: env.SOCIAL_META_WHATSAPP_WABA_ID }));
  const p = lista.find((x) => x.nombre === req.body.nombre && x.idioma === req.body.idioma);
  if (!p) throw new NotFoundError('Esa plantilla no está aprobada.');
  if (p.variables !== req.body.variables.length) throw new ValidationError(`La plantilla pide ${p.variables} dato(s).`);
  const metaId = await deMeta(meta.enviarPlantilla({ canal: c.canal, cuenta: c.cuenta, contacto: c.contacto }, req.body, metaConfig('whatsapp')));
  const texto = p.texto.replace(/\{\{(\d+)\}\}/g, (_m, n) => req.body.variables[Number(n) - 1] ?? '');
  await registrarEnviado(c, { texto: texto || `📋 Plantilla ${p.nombre}`, metaId, extra: { plantilla: p.nombre } });
  return ok(res, { estado: 'enviado' });
}));

// Inicio del día en Perú (UTC−5, sin horario de verano).
function inicioDelDia(ahora = new Date()) {
  const peru = new Date(ahora.getTime() - 5 * 3600000);
  return new Date(Date.UTC(peru.getUTCFullYear(), peru.getUTCMonth(), peru.getUTCDate(), 5));
}
const CANALES = ['instagram', 'facebook', 'whatsapp'];
// Los números de los filtros de la app: se cuentan en el servidor, no solo entre los 100 cargados.
router.get('/contadores', validate({ query: z.object({ canal: z.enum(CANALES).optional() }) }), asyncHandler(async (req, res) => {
  const canal = req.query.canal || { in: CANALES };
  const [noLeidos, conmigo, bot] = await Promise.all([
    db.socialConversacion.count({ where: { canal, noLeidos: { gt: 0 } } }),
    db.socialConversacion.count({ where: { canal, humano: true, noLeidos: { gt: 0 } } }),
    db.socialConversacion.count({ where: { canal, humano: false, noLeidos: { gt: 0 } } }),
  ]);
  return ok(res, { noLeidos, conmigo, bot });
}));
router.get('/resumen', asyncHandler(async (_req, res) => {
  const desde = inicioDelDia();
  const hoy = { gte: desde };
  const [recibidos, personas, bot, equipo, compras, noCompraron] = await Promise.all([
    db.socialTrabajo.count({ where: { autor: 'CLIENTE', createdAt: hoy } }),
    db.socialTrabajo.findMany({ where: { autor: 'CLIENTE', createdAt: hoy }, distinct: ['conversacionId'], select: { conversacionId: true, conversacion: { select: { canal: true } } } }),
    db.socialTrabajo.count({ where: { autor: 'CLIENTE', estado: 'ENVIADO', updatedAt: hoy, AND: [{ respuesta: { not: null } }, { respuesta: { not: '' } }] } }),
    db.socialTrabajo.count({ where: { autor: 'ADMIN', createdAt: hoy, estado: { not: 'ERROR' } } }),
    db.socialConversacion.findMany({ where: { resultado: 'COMPRO', resultadoAt: hoy }, select: { resultadoProducto: true } }),
    db.socialConversacion.count({ where: { resultado: 'NO_COMPRO', resultadoAt: hoy } }),
  ]);
  // Por red, las mismas personas de arriba (incluye quien solo comentó una publicación).
  const porCanal = CANALES.map((canal) => [canal, personas.filter((x) => x.conversacion?.canal === canal).length]);
  const productos = {};
  for (const x of compras) productos[x.resultadoProducto || 'Otro'] = (productos[x.resultadoProducto || 'Otro'] || 0) + 1;
  return ok(res, { desde, recibidos, personas: personas.length, bot, equipo, compraron: compras.length, productos, noCompraron, porCanal: Object.fromEntries(porCanal) });
}));

const cuerpoRespuesta = z.object({
  texto: z.string().trim().min(1).max(1000),
  // Responder a un comentario concreto: por privado (abre el chat) o debajo del comentario.
  comentario: z.string().uuid().optional(),
  via: z.enum(['privado', 'publico']).optional(),
  // Responder citando un mensaje del chat (el id del mensaje, o <id>-bot para uno del bot).
  citar: z.string().regex(/^[0-9a-f-]{36}(-bot)?$/).optional(),
  clienteId: z.string().uuid().optional(),
}).strict().refine((b) => !b.comentario === !b.via, { message: 'Indica el comentario y cómo responderlo.' });
router.post('/conversaciones/:id/responder', validate({ params, body: cuerpoRespuesta }), asyncHandler(async (req, res) => {
  if (!env.SOCIAL_META_ENABLED) throw new ConflictError('La conexión directa con Meta está apagada.');
  const trabajoId = req.body.clienteId || randomUUID();
  // El ID del mensaje optimista es también la clave de reintento: nunca reenviar por un
  // timeout HTTP si la primera transacción ya lo confirmó.
  if (req.body.clienteId) {
    const previo = await db.socialTrabajo.findFirst({ where: { id: trabajoId, conversacionId: req.params.id, autor: 'ADMIN' } });
    if (previo) {
      // Repetir HTTP confirma la misma operación. Solo un fallo inequívoco permite
      // volver a poner el mensaje del equipo en cola; INCIERTO requiere revisar Meta.
      if (previo.estado === 'ERROR') {
        await db.$transaction(async (tx) => {
          const c = await buscar(req.params.id, tx);
          if (sobreComentarioAdmin(previo.evento)) {
            if (!comentarioVigente(previo.evento, new Date())) throw new ConflictError('Meta solo permite responder comentarios de los últimos 7 días.');
          } else if (!ventana(c.ultimoDelClienteAt, new Date())) throw new ConflictError('No hay una conversación privada abierta en las últimas 24 horas.');
          await tx.socialConversacion.updateMany({ where: { id: c.id, humano: false }, data: { humano: true, revision: { increment: 1 } } });
          const actualizado = await tx.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: turnoEquipo(c.humanoHasta), lease: null, busyUntil: null } });
          await tx.socialTrabajo.updateMany({ where: { id: previo.id, conversacionId: c.id, autor: 'ADMIN', estado: 'ERROR' }, data: { estado: 'PENDIENTE', intentos: 0, proximoAt: new Date(), revision: actualizado.revision, error: null } });
        });
      }
      return ok(res, { estado: 'encolado', id: previo.id });
    }
  }
  await db.$transaction(async (tx) => {
    const c = await buscar(req.params.id, tx);
    const tamano = c.canal === 'instagram' ? Buffer.byteLength(req.body.texto, 'utf8') : req.body.texto.length;
    if (tamano > 1000) throw new ValidationError('El mensaje supera el límite del canal. Acórtalo antes de enviarlo.');
    let destino = { tipo: 'privado', timestamp: new Date().toISOString() };
    if (req.body.comentario) {
      const original = await tx.socialTrabajo.findFirst({ where: { id: req.body.comentario, conversacionId: c.id, autor: 'CLIENTE' } });
      if (!original || original.evento?.tipo !== 'comentario' || !original.evento.comentarioId || c.canal === 'whatsapp') throw new NotFoundError('Comentario no encontrado.');
      if (!comentarioVigente(original.evento, new Date())) throw new ConflictError('Meta solo permite responder comentarios de los últimos 7 días.');
      if (req.body.via === 'privado') {
        const previas = await tx.socialTrabajo.findMany({ where: { conversacionId: c.id, autor: 'ADMIN', estado: { in: RESPONDIDO } }, select: { evento: true } });
        if (previas.some((t) => t.evento?.tipo === 'respuesta_privada' && t.evento.comentarioId === original.evento.comentarioId)) {
          throw new ConflictError('Ese comentario ya tiene su respuesta privada. Meta solo permite una: sigue la conversación cuando el cliente conteste.');
        }
      }
      // El timestamp es el del comentario: el plazo de 7 días se cuenta desde él.
      destino = { tipo: req.body.via === 'privado' ? 'respuesta_privada' : 'comentario', comentarioId: original.evento.comentarioId, timestamp: original.evento.timestamp };
    } else if (!ventana(c.ultimoDelClienteAt, new Date())) {
      throw new ConflictError('No hay una conversación privada abierta en las últimas 24 horas.');
    } else if (req.body.citar) {
      destino = { ...destino, ...await citaDe(tx, c.id, req.body.citar) };
    }
    await tx.socialConversacion.updateMany({ where: { id: c.id, humano: false }, data: { humano: true, revision: { increment: 1 } } });
    const actualizado = await tx.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: turnoEquipo(c.humanoHasta), noLeidos: 0, lease: null, busyUntil: null, ultimoMensajeAt: new Date() } });
    const evento = randomUUID();
    await tx.socialTrabajo.create({ data: {
      id: trabajoId, clave: hash('admin', evento), conversacionId: c.id, autor: 'ADMIN', texto: req.body.texto, revision: actualizado.revision,
      evento: { canal: c.canal, cuenta: c.cuenta, contacto: c.contacto, evento, texto: req.body.texto, eco: false, ...destino },
    } });
  }).catch(async (error) => {
    // Dos reintentos simultáneos con el mismo ID: la restricción única decide quién lo guardó.
    if (error.code !== 'P2002' || !req.body.clienteId || !await db.socialTrabajo.findFirst({ where: { id: trabajoId, conversacionId: req.params.id, autor: 'ADMIN' } })) throw error;
  });
  return ok(res, { estado: 'encolado', id: trabajoId });
}));
module.exports = router;
