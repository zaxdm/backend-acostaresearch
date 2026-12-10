'use strict';

const crypto = require('node:crypto');
const env = require('../../config/env');
const logger = require('../../config/logger');
const prisma = require('../../lib/prisma');
const { sendMail } = require('../../lib/mailer');
const { INFORMATIVOS, OFERTAS } = require('./anuncios.plantillas');

/**
 * El anuncio mensual del Método a quien se registró y nunca compró.
 *
 *   A quién:   cuenta de usuario activa, que entró al menos una vez, sin ninguna
 *              licencia ni pago cobrado, que no se dio de baja y no viene de un
 *              enlace de prueba.
 *   Cuándo:    el primero a los 30 días de crear la cuenta; los siguientes, 30
 *              días después del anterior. Nunca se ponen al día los atrasados:
 *              quien lleva un año registrado recibe el 1 y, al mes, el 2.
 *   Cuántos:   como mucho `ANUNCIOS_METODO_TOPE` por persona (12) y
 *              `ANUNCIOS_METODO_MAX_DIA` por pasada (40); los primeros, los que
 *              entraron más recientemente.
 *   Cuál:      cada tercer correo es la oferta (con otra redacción cada vez);
 *              los demás, un informativo que esa persona no haya recibido,
 *              empezando por uno distinto para cada cuenta, para que no le
 *              llegue lo mismo a todos el mismo día.
 *
 * Comparte con los avisos de avance la tabla `avisos_avance` (tipo
 * ANUNCIO_METODO, clave «<número>:<pieza>»), la baja y la pausa de 3 días.
 * Si compra, deja de cumplir la condición y no recibe más.
 *
 * APAGADO por defecto (`ANUNCIOS_METODO_ACTIVOS`).
 */

const DIA_MS = 24 * 60 * 60 * 1000;
const CADA_DIAS = 30;
const PAUSA_DIAS = 3;
const TIPO = 'ANUNCIO_METODO';

const hace = (ahora, dias) => new Date(ahora.getTime() - dias * DIA_MS);

/** Un número fijo por cuenta, para que cada una empiece por un texto distinto. */
function desfase(userId, total) {
  if (total === 0) return 0;
  return crypto.createHash('sha256').update(String(userId)).digest().readUInt32BE(0) % total;
}

/**
 * Qué pieza le toca a la persona en su correo número `numero` (1, 2, 3…).
 * Pura. `yaRecibidas` son las piezas que ya le llegaron; `hayResena` dice si
 * se puede usar el informativo de la reseña. Devuelve la pieza o null.
 */
function piezaQueToca({ numero, userId, yaRecibidas = [], hayResena = false }) {
  const recibidas = new Set(yaRecibidas);
  if (numero % 3 === 0) {
    const libres = OFERTAS.filter((o) => !recibidas.has(o.pieza));
    return libres[0] ?? null;
  }
  const posibles = INFORMATIVOS.filter((i) => hayResena || !i.necesitaResena);
  const inicio = desfase(userId, posibles.length);
  for (let paso = 0; paso < posibles.length; paso += 1) {
    const pieza = posibles[(inicio + paso) % posibles.length];
    if (!recibidas.has(pieza.pieza)) return pieza;
  }
  return null;
}

/** Si ya le toca otro: 30 días desde la cuenta o desde el último anuncio. */
function leTocaYa({ creadaAt, ultimoAt, enviados, ahora, tope }) {
  if (enviados >= tope) return false;
  const desde = ultimoAt ?? creadaAt;
  return desde <= hace(ahora, CADA_DIAS);
}

/** «https://wa.me/51923095940» → «923 095 940». */
function numeroVisible(url) {
  const digitos = String(url ?? '').replace(/\D/g, '');
  const local = digitos.startsWith('51') && digitos.length === 11 ? digitos.slice(2) : digitos;
  return local.length === 9 ? local.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3') : '';
}

function whatsappCon(texto) {
  const url = env.SUPPORT_WHATSAPP_URL;
  if (!url) return null;
  const separador = url.includes('?') ? '&' : '?';
  return { href: `${url}${separador}text=${encodeURIComponent(texto)}`, numero: numeroVisible(url) };
}

function soles(monto) {
  return `S/${Number(monto).toLocaleString('es-PE', { maximumFractionDigits: 2 })}`;
}

/** Los datos de la oferta: precio, el normal tachado si se sabe y el enlace. */
async function datosDeOferta() {
  const plan = await prisma.plan.findUnique({
    where: { code: env.ANUNCIO_PLAN_CODE },
    select: { priceCents: true },
  });
  const normal = plan ? plan.priceCents / 100 : null;
  return {
    precio: env.ANUNCIO_OFERTA_PRECIO,
    normal: normal && normal > env.ANUNCIO_OFERTA_PRECIO ? normal : null,
    url: env.ANUNCIO_OFERTA_URL ?? null,
  };
}

/** Una reseña real, aprobada, de cinco estrellas y de largo razonable; o null. */
async function unaResena() {
  const resenas = await prisma.resenaServicio.findMany({
    where: { estado: 'APROBADA', estrellas: 5 },
    orderBy: [{ destacada: 'desc' }, { createdAt: 'desc' }],
    take: 20,
    select: { nombre: true, oficio: true, comentario: true },
  });
  return (
    resenas.find((r) => {
      const largo = String(r.comentario ?? '').trim().length;
      return largo >= 30 && largo <= 400 && String(r.nombre ?? '').trim();
    }) ?? null
  );
}

function candidatos(ahora) {
  return prisma.user.findMany({
    where: {
      role: 'USER',
      status: 'ACTIVE',
      trialLinkId: null,
      avisosApagadosAt: null,
      lastLoginAt: { not: null },
      createdAt: { lte: hace(ahora, CADA_DIAS) },
      licenses: { none: {} },
      payments: { none: { status: 'PAID' } },
    },
    orderBy: { lastLoginAt: 'desc' },
    select: { id: true, email: true, firstName: true, createdAt: true },
  });
}

const anunciosService = {
  /**
   * La pasada del día. Con `soloVer` no manda nada: devuelve a quién escribiría
   * y qué pieza. Devuelve { enviados, fallados, lista }.
   */
  async enviarDelDia({ ahora = new Date(), soloVer = false } = {}) {
    if (!env.ANUNCIOS_METODO_ACTIVOS && !soloVer) return { enviados: 0, fallados: 0, lista: [] };

    const usuarios = (await candidatos(ahora)).filter((u) => u.email);
    if (usuarios.length === 0) return { enviados: 0, fallados: 0, lista: [] };

    const previos = await prisma.avisoAvance.findMany({
      where: { userId: { in: usuarios.map((u) => u.id) } },
      select: { userId: true, tipo: true, clave: true, enviadoAt: true },
    });
    const porUsuario = new Map();
    for (const fila of previos) {
      if (!porUsuario.has(fila.userId)) porUsuario.set(fila.userId, []);
      porUsuario.get(fila.userId).push(fila);
    }

    const resena = await unaResena();
    const elegidos = [];
    for (const usuario of usuarios) {
      if (elegidos.length >= env.ANUNCIOS_METODO_MAX_DIA) break;
      const suyos = porUsuario.get(usuario.id) ?? [];
      if (suyos.some((f) => f.enviadoAt >= hace(ahora, PAUSA_DIAS))) continue;
      const anuncios = suyos.filter((f) => f.tipo === TIPO);
      const ultimoAt = anuncios.reduce((max, f) => (!max || f.enviadoAt > max ? f.enviadoAt : max), null);
      if (
        !leTocaYa({
          creadaAt: usuario.createdAt,
          ultimoAt,
          enviados: anuncios.length,
          ahora,
          tope: env.ANUNCIOS_METODO_TOPE,
        })
      ) {
        continue;
      }
      const numero = anuncios.length + 1;
      const pieza = piezaQueToca({
        numero,
        userId: usuario.id,
        yaRecibidas: anuncios.map((f) => f.clave.split(':')[1]),
        hayResena: Boolean(resena),
      });
      if (pieza) elegidos.push({ usuario, numero, pieza });
    }

    const lista = elegidos.map(({ usuario, numero, pieza }) => ({
      email: usuario.email,
      numero,
      pieza: pieza.pieza,
    }));
    if (soloVer || elegidos.length === 0) return { enviados: 0, fallados: 0, lista };

    // Aquí y no arriba: avisos.service carga este módulo.
    const { enlaceDeBaja } = require('./avisos.service');
    const oferta = await datosDeOferta();
    const whatsapp = whatsappCon(`Hola, quiero el Método de Tesis a ${soles(oferta.precio)}`);

    let enviados = 0;
    let fallados = 0;
    for (const { usuario, numero, pieza } of elegidos) {
      const baja = enlaceDeBaja(usuario.id);
      const mensaje = pieza.armar({
        firstName: String(usuario.firstName ?? '').trim() || 'Hola',
        email: usuario.email,
        resena,
        oferta,
        whatsapp,
        baja,
      });
      try {
        await sendMail({
          to: usuario.email,
          subject: mensaje.subject,
          text: mensaje.text,
          html: mensaje.html,
          headers: {
            'List-Unsubscribe': `<${baja}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        });
        await prisma.avisoAvance
          .create({ data: { userId: usuario.id, tipo: TIPO, clave: `${numero}:${pieza.pieza}` } })
          .catch((error) => {
            if (error?.code !== 'P2002') throw error;
          });
        enviados += 1;
      } catch (error) {
        fallados += 1;
        logger.error({ err: error, userId: usuario.id, pieza: pieza.pieza }, 'No salió un anuncio del Método');
      }
    }

    logger.info({ enviados, fallados }, 'Anuncios del Método del día');
    return { enviados, fallados, lista };
  },
};

module.exports = anunciosService;
module.exports.piezaQueToca = piezaQueToca;
module.exports.leTocaYa = leTocaYa;
module.exports.numeroVisible = numeroVisible;
