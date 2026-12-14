'use strict';
const { Prisma } = require('@prisma/client');

// Un nombre de perfil debe tener letras: los signos o emojis solos no identifican a nadie.
function nombrePerfil(valor) {
  const nombre = String(valor || '').trim().slice(0, 120);
  return /\p{L}/u.test(nombre) ? nombre : '';
}

async function pagina(db, q, resumen) {
  const limite = Number(q.limite);
  const cursor = q.antes ? JSON.parse(Buffer.from(q.antes, 'base64url').toString()) : null;
  const lista = await db.socialConversacion.findMany({
    where: {
      canal: q.canal || { in: ['instagram', 'facebook', 'whatsapp'] },
      ...(q.humano ? { humano: q.humano === 'true' } : {}),
      ...(q.busqueda ? { OR: [{ nombre: { contains: q.busqueda } }, { contacto: { contains: q.busqueda } }] } : {}),
      ...(cursor ? { AND: [{ OR: [{ ultimoMensajeAt: { lt: new Date(cursor.fecha) } }, { ultimoMensajeAt: new Date(cursor.fecha), id: { lt: cursor.id } }] }] } : {}),
    },
    orderBy: [{ ultimoMensajeAt: 'desc' }, { id: 'desc' }], take: limite + 1, select: resumen,
  });
  const filas = lista.slice(0, limite);
  // Dos consultas por página. El índice por conversación/fecha resuelve cada último mensaje;
  // no se cargan los historiales JSON ni todos los trabajos de las conversaciones.
  const ultimos = filas.length ? await db.$queryRaw(Prisma.sql`
    SELECT t.conversacionId, t.autor, LEFT(t.texto, 240) texto,
      LEFT(t.respuesta, 240) respuesta, t.estado
    FROM SocialTrabajo t WHERE t.id IN (
      SELECT (SELECT j.id FROM SocialTrabajo j
        WHERE j.conversacionId = c.id AND (j.estado <> 'IGNORADO' OR j.autor = 'CLIENTE')
        ORDER BY j.createdAt DESC, j.id DESC LIMIT 1)
      FROM SocialConversacion c WHERE c.id IN (${Prisma.join(filas.map((c) => c.id))})
    )`) : [];
  const porId = new Map(ultimos.map((t) => [t.conversacionId, t]));
  const ultima = filas.at(-1);
  return {
    items: filas.map(({ clave: _clave, ...c }) => {
      const t = porId.get(c.id);
      return { ...c, ultimo: t ? { texto: t.respuesta || t.texto, autor: t.respuesta ? 'BOT' : t.autor, envio: t.autor === 'CLIENTE' && !t.respuesta ? 'RECIBIDO' : t.estado } : null };
    }),
    siguiente: lista.length > limite ? Buffer.from(JSON.stringify({ fecha: ultima.ultimoMensajeAt.toISOString(), id: ultima.id })).toString('base64url') : null,
  };
}
function cursorValido(valor) {
  try {
    const c = JSON.parse(Buffer.from(valor, 'base64url').toString());
    return /^[0-9a-f-]{36}$/i.test(c.id) && typeof c.fecha === 'string' && Number.isFinite(new Date(c.fecha).getTime());
  } catch { return false; }
}
module.exports = { nombrePerfil, pagina, cursorValido };
