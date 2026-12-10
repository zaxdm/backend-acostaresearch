'use strict';

/**
 * Tesis en pareja (10-dic-2026).
 *
 * Una tesis para dos personas: el titular la compra (S/200 en la web, S/150 con
 * el código del Live) y añade a su compañero por correo. Cada uno tiene su
 * propia URL del conector y los dos trabajan sobre la MISMA tesis.
 *
 * Cómo se monta, sin tocar el conector: la licencia del compañero es una fila
 * más de `licenses` con el `userId` del TITULAR —así Claude ve su misma tesis,
 * sus fuentes y su Word— y dos marcas, `parejaDeId` (la del titular, de la que
 * toma estado, caducidad, topes y cupo; ver `conLaComprada`) y `parejaUserId`
 * (la cuenta del compañero, que es quien la ve en su panel). Es el mismo patrón
 * que el conector de AcostaIA atado a una compra.
 *
 * Reglas: dos personas como mucho; el compañero se cambia UNA vez desde el
 * panel (después, el administrador); una cuenta no puede ser compañera de dos
 * tesis del mismo método ni de una tesis teniendo ella misma ese método.
 */

const env = require('../../config/env');
const logger = require('../../config/logger');
const prisma = require('../../lib/prisma');
const { sendMail } = require('../../lib/mailer');
const { layout, escapar, appUrl } = require('../../lib/emailTemplates');
const { generateOpaqueToken, hashToken } = require('../../shared/utils/tokens');
const { ConflictError, NotFoundError, ValidationError } = require('../../shared/errors/AppError');

/** Cuántas veces puede cambiar de compañero el titular sin pedírselo al administrador. */
const CAMBIOS_PERMITIDOS = 1;

const MOTIVO_CAMBIO = 'Cambio de compañero en la tesis en pareja';
const MOTIVO_APAGADA = 'La licencia dejó de ser de tesis en pareja';

function urlDelConector(token) {
  return `${env.MCP_PUBLIC_URL.replace(/\/+$/, '')}/${token}`;
}

function nombreDe(usuario) {
  const nombre = [usuario?.firstName, usuario?.lastName].filter(Boolean).join(' ').trim();
  return nombre || usuario?.email || '';
}

const vigente = () => ({ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] });

/** Los accesos de compañero que siguen en pie de una licencia de titular. */
function companerosDe(licenseId, cliente = prisma) {
  return cliente.license.findMany({
    where: { parejaDeId: licenseId, status: { not: 'REVOKED' } },
    select: {
      id: true,
      parejaUserId: true,
      createdAt: true,
      companero: { select: { email: true, firstName: true, lastName: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
}

/** Corta los accesos de compañero de una licencia (al cambiarlo o al apagar la pareja). */
function cortarCompaneros(licenseId, motivo, cliente = prisma) {
  return cliente.license.updateMany({
    where: { parejaDeId: licenseId, status: { not: 'REVOKED' } },
    data: { status: 'REVOKED', revokedAt: new Date(), revokedReason: motivo },
  });
}

/**
 * Crea el acceso del compañero. Devuelve la URL en claro: es el único momento
 * en que existe (de la licencia solo se guarda el hash del token).
 */
async function crearAcceso(titular, companeroId, cliente = prisma) {
  const token = generateOpaqueToken(32);
  const fila = await cliente.license.create({
    data: {
      userId: titular.userId,
      productCode: titular.productCode,
      tokenHash: hashToken(token),
      tokenHint: token.slice(0, 8),
      delivery: titular.delivery,
      parejaDeId: titular.id,
      parejaUserId: companeroId,
    },
    select: { id: true },
  });
  return { licenseId: fila.id, connectorUrl: urlDelConector(token) };
}

/** Por qué esta cuenta no puede ser compañera de esta tesis, o null si puede. */
async function impedimento(cuenta, titular) {
  if (!cuenta) return null;
  if (cuenta.id === titular.userId) return 'Ese es tu propio correo. Escribe el de tu compañero o compañera.';
  if (cuenta.status !== 'ACTIVE') return 'Esa cuenta no está activa. Escríbenos por WhatsApp y lo revisamos.';

  const [propia, deOtro] = await Promise.all([
    prisma.license.findFirst({
      where: {
        userId: cuenta.id,
        productCode: titular.productCode,
        status: { not: 'REVOKED' },
        acostaiaDeId: null,
        parejaDeId: null,
        ...vigente(),
      },
      select: { id: true },
    }),
    prisma.license.findFirst({
      where: {
        parejaUserId: cuenta.id,
        productCode: titular.productCode,
        status: { not: 'REVOKED' },
        NOT: { parejaDeId: titular.id },
      },
      select: { id: true },
    }),
  ]);
  if (propia) return 'Esa cuenta ya tiene su propio método de tesis. Para hacer la tesis juntos, el compañero tiene que ser alguien que no lo tenga.';
  if (deOtro) return 'Esa cuenta ya es compañera en otra tesis en pareja.';
  return null;
}

// ── Correos ─────────────────────────────────────────────────────────────────

/** Al compañero: le añadieron a una tesis en pareja. Sin URL: la ve en su panel. */
function correoInvitacion({ titular, tieneCuenta }) {
  const quien = nombreDe(titular);
  const panel = `${appUrl()}/perfil`;
  const registro = `${appUrl()}/auth/registro`;
  const pasos = tieneCuenta
    ? [
        `Entra a acostaresearch.com con tu cuenta y abre «Por dónde vas»: pulsa «Obtener mi URL» y ahí está tu URL del conector.`,
        'Instálala en Claude con la guía de instalación, como cualquier compra.',
      ]
    : [
        'Crea tu cuenta en acostaresearch.com con ESTE mismo correo.',
        'Al entrar, abre «Por dónde vas» y pulsa «Obtener mi URL»: esa es tu URL del conector.',
        'Instálala en Claude con la guía de instalación, como cualquier compra.',
      ];
  const enlace = tieneCuenta ? panel : registro;

  return {
    subject: `${quien} te añadió a su tesis en pareja · Acosta Research`,
    text: [
      'Hola:',
      '',
      `${quien} te añadió como compañero o compañera de su tesis en pareja. Los dos trabajan sobre la misma tesis, cada uno con su propio acceso.`,
      '',
      ...pasos.map((paso, i) => `${i + 1}. ${paso}`),
      '',
      enlace,
    ].join('\n'),
    html: layout(
      'Te añadieron a una tesis en pareja',
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola: <strong>${escapar(quien)}</strong>
         te añadió como compañero o compañera de su tesis en pareja. Los dos trabajan sobre la misma
         tesis, cada uno con su propio acceso.</p>
       <ol style="margin:0 0 22px;padding-left:20px;font-size:15px;line-height:1.7">
         ${pasos.map((paso) => `<li>${escapar(paso)}</li>`).join('')}
       </ol>
       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">${tieneCuenta ? 'Abrir mi panel' : 'Crear mi cuenta'}</a>
       </p>`,
      { preheader: 'Tu acceso a la tesis en pareja te espera en tu panel, en «Por dónde vas».' },
    ),
  };
}

function avisarAlCompanero({ email, titular, tieneCuenta }) {
  sendMail({ to: email, ...correoInvitacion({ titular, tieneCuenta }) }).catch((error) => {
    logger.error({ err: error }, 'No se pudo enviar el correo de la tesis en pareja');
  });
}

// ── Lo que se usa desde fuera ───────────────────────────────────────────────

/**
 * El titular añade (o cambia) a su compañero por correo.
 *
 * Si el correo ya tiene cuenta, el acceso se crea en el acto; si no, queda
 * apuntado en `parejaCorreo` y se crea cuando esa persona entre a su panel
 * (`reclamarPendientes`). El administrador (`esAdmin`) no gasta el cambio.
 */
async function anadirCompanero({ licenseId, userId, email, esAdmin = false }) {
  const correo = String(email ?? '').trim().toLowerCase();
  if (!correo) {
    throw new ValidationError('Escribe el correo de tu compañero o compañera.');
  }

  const titular = await prisma.license.findFirst({
    where: {
      id: licenseId,
      ...(esAdmin ? {} : { userId }),
      acostaiaDeId: null,
      parejaDeId: null,
    },
    select: {
      id: true,
      userId: true,
      productCode: true,
      status: true,
      expiresAt: true,
      delivery: true,
      pareja: true,
      parejaCorreo: true,
      parejaCambios: true,
      user: { select: { email: true, firstName: true, lastName: true } },
    },
  });
  if (!titular) throw new NotFoundError('No encontramos esa licencia.');
  if (!titular.pareja) throw new ConflictError('Esta licencia no es de tesis en pareja.');
  if (titular.status !== 'ACTIVE' || (titular.expiresAt && titular.expiresAt <= new Date())) {
    throw new ConflictError('Esta licencia no está activa: renuévala para añadir a tu compañero.');
  }

  const actuales = await companerosDe(titular.id);
  const actual = actuales[0]?.companero?.email?.toLowerCase() ?? titular.parejaCorreo ?? null;
  if (actual === correo) return estadoDeLaPareja(titular.id);

  const esCambio = Boolean(actual);
  if (esCambio && !esAdmin && titular.parejaCambios >= CAMBIOS_PERMITIDOS) {
    throw new ConflictError(
      'Ya cambiaste de compañero una vez. Si necesitas otro cambio, escríbenos por WhatsApp.',
    );
  }

  const cuenta = await prisma.user.findUnique({
    where: { email: correo },
    select: { id: true, status: true },
  });
  const problema = await impedimento(cuenta, titular);
  if (problema) throw new ConflictError(problema);

  await prisma.$transaction(async (tx) => {
    if (esCambio) await cortarCompaneros(titular.id, MOTIVO_CAMBIO, tx);
    await tx.license.update({
      where: { id: titular.id },
      data: {
        parejaCorreo: cuenta ? null : correo,
        ...(esCambio && !esAdmin && { parejaCambios: { increment: 1 } }),
      },
    });
    if (cuenta) await crearAcceso(titular, cuenta.id, tx);
  });

  logger.info(
    { licenseId: titular.id, conCuenta: Boolean(cuenta), cambio: esCambio, esAdmin },
    'Tesis en pareja: compañero añadido',
  );
  avisarAlCompanero({ email: correo, titular: titular.user, tieneCuenta: Boolean(cuenta) });

  return estadoDeLaPareja(titular.id);
}

/**
 * Lo que el panel enseña de la pareja en la licencia del titular: el compañero
 * (o el correo invitado que aún no tiene cuenta) y si todavía puede cambiarlo.
 */
async function estadoDeLaPareja(licenseId) {
  const titular = await prisma.license.findUnique({
    where: { id: licenseId },
    select: { pareja: true, parejaCorreo: true, parejaCambios: true },
  });
  if (!titular?.pareja) return null;
  const [companero] = await companerosDe(licenseId);
  return {
    companero: companero
      ? { email: companero.companero?.email ?? null, nombre: nombreDe(companero.companero), desde: companero.createdAt }
      : null,
    pendiente: companero ? null : titular.parejaCorreo,
    puedeCambiar: titular.parejaCambios < CAMBIOS_PERMITIDOS,
  };
}

/**
 * Crea los accesos que esperaban a que esta cuenta existiera (el titular la
 * invitó antes de que se registrara). Se llama al abrir «Mis compras».
 *
 * El `updateMany` que vacía `parejaCorreo` es la reserva: si dos peticiones
 * llegan a la vez, solo una lo encuentra todavía puesto y crea el acceso.
 */
async function reclamarPendientes(userId) {
  const cuenta = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, status: true },
  });
  if (!cuenta?.email || cuenta.status !== 'ACTIVE') return [];

  const esperando = await prisma.license.findMany({
    where: {
      parejaCorreo: cuenta.email.toLowerCase(),
      pareja: true,
      status: 'ACTIVE',
      acostaiaDeId: null,
      parejaDeId: null,
      ...vigente(),
    },
    select: { id: true, userId: true, productCode: true, delivery: true },
  });

  const creados = [];
  for (const titular of esperando) {
    if (await impedimento(cuenta, titular)) continue;
    const acceso = await prisma.$transaction(async (tx) => {
      const reservada = await tx.license.updateMany({
        where: { id: titular.id, parejaCorreo: cuenta.email.toLowerCase() },
        data: { parejaCorreo: null },
      });
      if (reservada.count !== 1) return null;
      return crearAcceso(titular, cuenta.id, tx);
    });
    if (acceso) {
      logger.info({ licenseId: titular.id }, 'Tesis en pareja: el compañero invitado ya tiene acceso');
      creados.push(acceso);
    }
  }
  return creados;
}

/** Los accesos de compañero de esta cuenta, para «Mis compras». */
function accesosComoCompanero(userId) {
  return prisma.license.findMany({
    where: { parejaUserId: userId, parejaDeId: { not: null }, status: { not: 'REVOKED' } },
    select: {
      id: true,
      productCode: true,
      tokenHint: true,
      status: true,
      callsTotal: true,
      lastUsedAt: true,
      delivery: true,
      createdAt: true,
      parejaDeId: true,
      user: { select: { email: true, firstName: true, lastName: true } },
      parejaDe: {
        select: {
          status: true,
          expiresAt: true,
          callsPerDay: true,
          callsPerMonth: true,
          costCentsPerMonth: true,
          callsLimitTotal: true,
          costCentsLimitTotal: true,
          counter: {
            select: { callsToday: true, callsMonth: true, costCentsMonth: true, dayStamp: true, monthStamp: true },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });
}

/**
 * Para las rutas de la web: de qué titular es la tesis en pareja que esta
 * cuenta comparte, por método. Vacío si no es compañera de nadie.
 */
async function titularesDe(userId) {
  const filas = await prisma.license.findMany({
    where: {
      parejaUserId: userId,
      parejaDeId: { not: null },
      status: 'ACTIVE',
      parejaDe: { status: 'ACTIVE', ...vigente() },
    },
    select: { productCode: true, userId: true },
  });
  return new Map(filas.map((f) => [f.productCode, f.userId]));
}

/**
 * Administrador: enciende o apaga la pareja en una licencia de titular. Al
 * apagarla se cortan los accesos del compañero y se olvida la invitación.
 */
async function setPareja({ id, activar }) {
  const titular = await prisma.license.findFirst({
    where: { id, acostaiaDeId: null, parejaDeId: null },
    select: { id: true, productCode: true },
  });
  if (!titular) throw new NotFoundError('No encontramos esa licencia.');

  if (activar) {
    const { esTesisDelMetodo } = require('../productos/producto.perfil');
    if (!esTesisDelMetodo(titular.productCode)) {
      throw new ConflictError('La tesis en pareja es solo para el método de tesis.');
    }
  }

  await prisma.$transaction(async (tx) => {
    if (!activar) await cortarCompaneros(titular.id, MOTIVO_APAGADA, tx);
    await tx.license.update({
      where: { id: titular.id },
      data: activar ? { pareja: true } : { pareja: false, parejaCorreo: null },
    });
  });
  return estadoDeLaPareja(titular.id);
}

module.exports = {
  CAMBIOS_PERMITIDOS,
  anadirCompanero,
  estadoDeLaPareja,
  reclamarPendientes,
  accesosComoCompanero,
  titularesDe,
  setPareja,
  // Para las pruebas.
  correoInvitacion,
};
