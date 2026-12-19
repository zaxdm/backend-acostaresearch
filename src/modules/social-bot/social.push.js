'use strict';
const { createHash } = require('node:crypto');
const { GoogleAuth } = require('google-auth-library');
const db = require('../../lib/prisma');
const logger = require('../../config/logger');

const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const habilitado = () => Boolean(process.env.SOCIAL_FCM_PROJECT_ID);
const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });

function contenidoDe(aviso, conversacion, trabajo) {
  const canales = { instagram: 'Instagram', facebook: 'Facebook', whatsapp: 'WhatsApp' };
  if (!conversacion || !trabajo) return {
    title: `Nuevo mensaje en ${canales[aviso.canal] || 'redes'}`, body: 'Toca para abrir Atención en redes.',
  };
  const canal = canales[conversacion.canal] || 'redes';
  const contacto = conversacion.contacto || '';
  const nombre = (conversacion.nombre || '').trim();
  let title;
  if (conversacion.canal === 'whatsapp' && /^\d{8,15}$/.test(contacto)) {
    const paises = { '51': [3, 3, 3], '52': [3, 3, 4], '57': [3, 3, 4], '54': [1, 2, 4, 4], '56': [1, 4, 4], '593': [2, 3, 4], '34': [3, 3, 3], '1': [3, 3, 4], '55': [2, 5, 4] };
    for (const [prefijo, grupos] of Object.entries(paises)) {
      if (!contacto.startsWith(prefijo) || contacto.length !== prefijo.length + grupos.reduce((a, b) => a + b, 0)) continue;
      let i = prefijo.length;
      title = `+${prefijo} ${grupos.map((n) => contacto.slice(i, i += n)).join(' ')}`;
      break;
    }
    title ||= `+${contacto.match(/.{1,3}/g).join(' ')}`;
  } else if (/\p{L}/u.test(nombre)) title = nombre;
  else if (contacto.startsWith('comentario')) title = `Comentario en ${conversacion.canal === 'instagram' ? 'Instagram' : 'Facebook'}`;
  else title = `Usuario de ${canal}`;

  let body = (trabajo.texto || '').replace(/\s+/gu, ' ').trim();
  if (body === '(Adjunto no procesado)') body = '📎 Archivo';
  if (!body) body = 'Nuevo mensaje';
  if (body.length > 200) {
    let corto = '';
    for (const { segment } of new Intl.Segmenter('es', { granularity: 'grapheme' }).segment(body)) {
      if (corto.length + segment.length > 199) break;
      corto += segment;
    }
    body = corto + '…';
  }
  return { title, body };
}

// Inyectables para verificar permisos, caducidad y reintentos sin contactar a Google.
function crearPush({ db, enviar, activo = habilitado, ahora = () => new Date() }) {
  async function encolar(tx, c, evento, clave) {
    if (!activo() || evento.eco) return;
    await tx.socialAviso.create({ data: { clave, conversacionId: c.id, canal: c.canal } });
  }

  async function autorizado(d) {
    // La familia sobrevive a la rotación; cerrar sesión revoca toda la familia.
    const session = await db.refreshToken.findFirst({ where: {
      familyId: d.familyId, userId: d.userId, sessionVersion: d.sessionVersion,
      revokedAt: null, expiresAt: { gt: ahora() },
      user: { role: 'ADMIN', status: 'ACTIVE', sessionVersion: d.sessionVersion },
    }, select: { id: true } });
    return Boolean(session);
  }

  let ocupado = false;
  async function pasar() {
    if (!activo() || ocupado) return;
    ocupado = true;
    try {
      const avisos = await db.socialAviso.findMany({ where: { proximoAt: { lte: ahora() } },
        orderBy: { createdAt: 'asc' }, take: 20 });
      if (!avisos.length) return;
      const dispositivos = await db.socialDispositivo.findMany();
      const validos = [];
      for (const d of dispositivos) {
        if (await autorizado(d)) validos.push(d);
        else await db.socialDispositivo.deleteMany({ where: { tokenHash: d.tokenHash, familyId: d.familyId } });
      }
      for (const aviso of avisos) {
        if (ahora() - aviso.createdAt > 3600000) {
          await db.socialAviso.deleteMany({ where: { clave: aviso.clave } });
          continue;
        }
        let contenido = contenidoDe(aviso);
        if (validos.length) {
          try {
            const [conversacion, trabajo] = await Promise.all([
              db.socialConversacion.findUnique({ where: { id: aviso.conversacionId }, select: { canal: true, contacto: true, nombre: true } }),
              db.socialTrabajo.findUnique({ where: { clave: aviso.clave }, select: { texto: true } }),
            ]);
            contenido = contenidoDe(aviso, conversacion, trabajo);
          } catch {
            logger.warn({ codigo: 'SOCIAL_PUSH_CONTENT_FAILED' }, 'No se pudo leer el contenido del aviso de redes; se enviará el genérico');
          }
        }
        let retry = false;
        for (const d of validos) {
          try { await enviar(d.token, aviso, contenido); }
          catch (error) {
            if (error.tokenInvalido) {
              await db.socialDispositivo.deleteMany({ where: { tokenHash: d.tokenHash, familyId: d.familyId } });
            } else {
              retry = true;
              logger.warn({ codigo: 'SOCIAL_PUSH_FAILED' }, 'No se pudo enviar un aviso de redes; se reintentará');
            }
          }
        }
        if (retry && aviso.intentos < 5) {
          await db.socialAviso.update({ where: { clave: aviso.clave }, data: {
            intentos: { increment: 1 }, proximoAt: new Date(ahora().getTime() + 30000 * 2 ** aviso.intentos),
          } });
        } else await db.socialAviso.deleteMany({ where: { clave: aviso.clave } });
      }
    } finally { ocupado = false; }
  }
  return { encolar, pasar };
}

async function enviar(token, aviso, contenido) {
  const client = await auth.getClient();
  try {
    await client.request({
      url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(process.env.SOCIAL_FCM_PROJECT_ID)}/messages:send`,
      method: 'POST', timeout: 10000, retry: false,
      data: { message: {
        token, notification: contenido,
        data: { conversacionId: aviso.conversacionId },
        android: { priority: 'high', ttl: '3600s', notification: {
          tag: aviso.conversacionId, sound: 'default', visibility: 'PRIVATE',
        } },
      } },
    });
  } catch (error) {
    // INVALID_ARGUMENT puede ser un fallo del payload: solo UNREGISTERED elimina el token.
    const details = error.response?.data?.error?.details || [];
    error.tokenInvalido = details.some((d) => d.errorCode === 'UNREGISTERED');
    throw error;
  }
}

module.exports = { ...crearPush({ db, enviar }), crearPush, contenidoDe, habilitado, hashToken };
