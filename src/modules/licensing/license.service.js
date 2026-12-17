'use strict';

const crypto = require('node:crypto');
const env = require('../../config/env');
const logger = require('../../config/logger');
const { ERROR_CODES } = require('../../config/constants');
const { sendMail } = require('../../lib/mailer');
const plantillas = require('../../lib/emailTemplates');
const { guiaDeInstalacion } = require('../../lib/guiaAdjunta');
const licenseRepository = require('./license.repository');
const { revisarCorreos } = require('../../shared/utils/correo');
const { analizar, NIVELES } = require('./license.detector');
const limites = require('./license.limits');
const watch = require('./license.watch');
const prisma = require('../../lib/prisma');
const { exigirPais } = require('../../middlewares/panelDePais');
const { etiquetarCliente } = require('../../shared/utils/paisDelCliente');
const { visiblePara } = require('../billing/plan.visibilidad');
const { traeHerramientas, esTesisDelMetodo } = require('../productos/producto.perfil');
const proofStorage = require('../payments/proof.storage');
const { enlaceTerminado } = require('../trials/trial.plazo');
const referidosService = require('../referidos/referidos.service');
const userRepository = require('../users/user.repository');
const pareja = require('./license.pareja');
const {
  generateOpaqueToken,
  hashToken,
  addDays,
} = require('../../shared/utils/tokens');
const {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} = require('../../shared/errors/AppError');

/**
 * Alfabeto sin caracteres que se confunden al dictarlos por WhatsApp: fuera la
 * O y el 0, la I y el 1. El comprador va a teclear esto a mano.
 */
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GRUPOS = 3;
const LARGO_GRUPO = 4;

/** Días de histórico que mira el detector. */
const VENTANA_ANALISIS_DIAS = 30;

/**
 * Lo que oye quien llama al conector con una URL que no está en la base. Casi
 * siempre es una URL que ya se reemplazó al generar otra en el panel: la nueva
 * anula la anterior en el acto, y el conector sigue llamando con la vieja.
 */
const URL_QUE_YA_NO_VALE =
  'Esta URL del conector ya no vale: se generó una nueva o está mal copiada. ' +
  'Pega la última URL que generaste en tu panel de acostaresearch.com; si no la tienes, ' +
  'genera una nueva allí y pégala en todos los sitios donde uses el conector (Claude, ChatGPT…).';

function generarCodigo() {
  const grupos = [];
  for (let g = 0; g < GRUPOS; g += 1) {
    let grupo = '';
    for (let i = 0; i < LARGO_GRUPO; i += 1) {
      grupo += ALFABETO[crypto.randomInt(0, ALFABETO.length)];
    }
    grupos.push(grupo);
  }
  return `ACR-${grupos.join('-')}`;
}

/** Normaliza lo que teclea el comprador: mayúsculas y sin espacios sobrantes. */
function normalizarCodigo(codigo) {
  return codigo.trim().toUpperCase().replace(/\s+/g, '');
}

/**
 * El conector de AcostaIA atado a una compra (7-nov-2026) vale lo que valga la
 * comprada, en cada llamada: si se revoca, caduca o se renueva, este la sigue
 * sin tocarlo. Sale con la caducidad, los topes y el modo de entrega de la
 * comprada, para que el cupo y `estado_licencia` digan lo mismo que en Claude.
 */
async function conLaComprada(licencia) {
  // El compañero de una tesis en pareja (10-dic-2026) vale lo que valga la del
  // titular, igual que el conector de AcostaIA vale lo que la comprada.
  const dePareja = !licencia.acostaiaDeId && Boolean(licencia.parejaDeId);
  const comprada = await prisma.license.findUnique({
    where: { id: licencia.acostaiaDeId ?? licencia.parejaDeId },
    select: {
      status: true,
      expiresAt: true,
      callsPerDay: true,
      callsPerMonth: true,
      costCentsPerMonth: true,
      callsLimitTotal: true,
      costCentsLimitTotal: true,
      delivery: true,
      variasTesis: true,
    },
  });
  if (!comprada || comprada.status !== 'ACTIVE') {
    throw new AppError(
      dePareja
        ? 'El acceso de la tesis en pareja está desactivado. Escríbenos si crees que es un error.'
        : 'Tu acceso a este método en acostaresearch.com está desactivado. Escríbenos si crees que es un error.',
      { statusCode: 403, code: ERROR_CODES.LICENSE_REVOKED },
    );
  }
  if (comprada.expiresAt && comprada.expiresAt <= new Date()) {
    throw new AppError(
      dePareja
        ? 'El acceso de la tesis en pareja caducó. Quien la compró puede renovarlo en acostaresearch.com y los dos seguirán donde lo dejaron.'
        : 'Tu acceso a este método caducó. Renuévalo en acostaresearch.com y AcostaIA seguirá donde lo dejaste.',
      { statusCode: 403, code: ERROR_CODES.LICENSE_REVOKED },
    );
  }
  const { status: _status, ...deLaComprada } = comprada;
  return { ...licencia, ...deLaComprada };
}

/** De qué licencia es el contador de cupo (ver `license.limits`). */
async function claveDelCupo(licenseId) {
  const fila = await prisma.license.findUnique({
    where: { id: licenseId },
    select: { acostaiaDeId: true, parejaDeId: true },
  });
  return fila?.acostaiaDeId ?? fila?.parejaDeId ?? licenseId;
}

/** «Método de tesis · en pareja» en «Mis compras», para que se vea qué compró. */
function enPareja(nombre, esPareja) {
  return esPareja ? `${nombre} · en pareja` : nombre;
}

function urlDelConector(token) {
  return `${env.MCP_PUBLIC_URL.replace(/\/+$/, '')}/${token}`;
}

/**
 * Manda al comprador la URL que se acaba de emitir, sin bloquear el canje.
 *
 * Tiene que salir desde aquí y no desde el controlador porque el token en claro
 * solo existe dentro de esta función: en cuanto se devuelve, lo único que queda
 * en la base de datos es su SHA-256.
 *
 * Un fallo del correo no puede tumbar el canje —el código ya se gastó y la
 * licencia ya existe—, así que se registra y se sigue. Al comprador le queda la
 * URL en pantalla y «Nueva URL» en su panel.
 */
function avisarDeLaEntrega({ userId, planName, connectorUrl, expiresAt, adjuntarGuia = false }) {
  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then(async (usuario) => {
      if (!usuario?.email) return null;

      return sendMail({
        to: usuario.email,
        ...(adjuntarGuia && { attachments: await guiaDeInstalacion() }),
        ...plantillas.licenseReady({
          buyerEmail: usuario.email,
          firstName: usuario.firstName,
          planName,
          connectorUrl,
          expiresAt,
          via: 'codigo',
        }),
      });
    })
    .catch((error) => {
      logger.error({ err: error, userId }, 'No se pudo enviar el correo del canje');
    });
}

/**
 * Al comprador, cuando canjea un código de un producto que ya tenía: se le
 * alargó la licencia y no hay URL nueva que mandarle. Sin await, como el de la
 * entrega.
 */
function avisarDeLaRenovacion({ userId, planName, expiresAt, adjuntarGuia = false }) {
  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then(async (usuario) => {
      if (!usuario?.email) return null;

      return sendMail({
        to: usuario.email,
        ...(adjuntarGuia && { attachments: await guiaDeInstalacion() }),
        ...plantillas.licenseRenewed({
          buyerEmail: usuario.email,
          firstName: usuario.firstName,
          planName,
          expiresAt,
          via: 'codigo',
        }),
      });
    })
    .catch((error) => {
      logger.error({ err: error, userId }, 'No se pudo enviar el correo de la renovación por código');
    });
}

/**
 * Al comprador, cuando su licencia pasa a otro producto.
 *
 * Se cuentan los capítulos para poder decirle cuántos tiene ahora: «tienes 19
 * capítulos» dice algo, «se te amplió el acceso» no dice nada.
 *
 * Va sin await, como el de la entrega: que el correo tarde o falle no puede
 * dejar a medias un cambio que en la base ya está hecho.
 */
function avisarDelCambioDeProducto({ userId, planName, productCode }) {
  Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true, firstName: true } }),
    prisma.skill.count({
      where: { active: true, groups: { some: { productCode } } },
    }),
  ])
    .then(([usuario, capitulos]) => {
      if (!usuario?.email) return null;
      return sendMail({
        to: usuario.email,
        ...plantillas.licenseProductChanged({
          firstName: usuario.firstName,
          planName,
          capitulos,
        }),
      });
    })
    .catch((error) => {
      logger.error({ err: error, userId }, 'No se pudo avisar del cambio de producto');
    });
}

/**
 * Al comprador, cuando se le revoca la licencia desde el panel.
 *
 * Sin await, como el del cambio de producto: la licencia ya está revocada en la
 * base y un SMTP caído no puede hacer que el panel diga que falló. Devuelve la
 * promesa solo para que las pruebas puedan esperarla.
 */
/** Quién hizo una revocación o una reactivación, en palabras del panel. */
const ORIGENES = {
  ADMIN: 'un administrador',
  DETECTOR: 'el detector de uso compartido',
  CUENTA_BORRADA: 'su dueño, al borrar la cuenta',
  CATALOGO: 'el sistema, al retirar el producto',
};

/**
 * La vida de una licencia, de la más reciente a la más antigua: cuándo se
 * emitió, cada cobro, cada alerta del detector y cada revocación y
 * reactivación, con su motivo y quién la hizo.
 *
 * Las revocaciones que no pasan por `setStatus` —borrar la cuenta, retirar un
 * producto— no dejan evento; si la licencia está revocada y su historial no lo
 * cuenta, se añade a partir de lo que guarda la propia licencia.
 */
async function historialDe(id) {
  const [pagos, alertas, eventos, licencia] = await licenseRepository.historial(id);
  if (!licencia) return [];

  const adminIds = [...new Set(eventos.map((e) => e.adminId).filter(Boolean))];
  const admins = adminIds.length
    ? await prisma.user.findMany({
        where: { id: { in: adminIds } },
        select: { id: true, firstName: true, lastName: true },
      })
    : [];
  const nombreDe = (adminId) => {
    const admin = admins.find((a) => a.id === adminId);
    return admin ? `${admin.firstName} ${admin.lastName}`.trim() : null;
  };

  const entradas = [
    {
      fecha: licencia.createdAt,
      tipo: 'EMITIDA',
      titulo: 'Licencia emitida',
      detalle: licencia.activationCode ? 'Con un código de activación.' : null,
    },
    ...pagos.map((pago, i) => ({
      fecha: pago.paidAt ?? pago.createdAt,
      tipo: 'PAGO',
      titulo: i === 0 ? 'Compra' : 'Renovación',
      detalle:
        `${pago.plan?.name ?? 'Plan'} · ${(pago.amountCents / 100).toFixed(2)} ${pago.currency}` +
        ` · ${pago.provider}`,
    })),
    ...alertas.map((alerta) => ({
      fecha: alerta.createdAt,
      tipo: 'ALERTA',
      titulo:
        alerta.level === 'SOSPECHA_ALTA' ? 'Sospecha alta del detector' : 'Aviso del detector',
      detalle:
        (alerta.detalle ?? alerta.kind) +
        (alerta.action === 'NOTIFICADO'
          ? ' Se avisó al comprador.'
          : alerta.action === 'REVOCADO'
            ? ' Terminó en revocación.'
            : ''),
    })),
    ...eventos.map((evento) => {
      const quien = nombreDe(evento.adminId) ?? ORIGENES[evento.origen] ?? evento.origen;
      return {
        fecha: evento.createdAt,
        tipo: evento.tipo,
        titulo: `${evento.tipo === 'REVOCADA' ? 'Revocada' : 'Reactivada'} por ${quien}`,
        detalle: evento.motivo,
      };
    }),
  ];

  const revocacionContada =
    licencia.revokedAt &&
    eventos.some((e) => e.tipo === 'REVOCADA' && e.createdAt >= licencia.revokedAt);
  if (licencia.revokedAt && !revocacionContada) {
    entradas.push({
      fecha: licencia.revokedAt,
      tipo: 'REVOCADA',
      titulo: 'Revocada',
      detalle: licencia.revokedReason,
    });
  }

  return entradas.sort((a, b) => new Date(b.fecha) - new Date(a.fecha));
}

function avisarDeLaRevocacion({ userId, reason, licenseId }) {
  return prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then((usuario) => {
      if (!usuario?.email) return null;
      return sendMail({
        to: usuario.email,
        ...plantillas.licenseRevoked({ firstName: usuario.firstName, reason }),
      });
    })
    .catch((error) => {
      logger.error({ err: error, licenseId }, 'No se pudo avisar de la revocación');
    });
}

/**
 * Canjea un código que vende una membresía de «Preparar documento».
 *
 * Hace lo mismo que el canje de una licencia y por los mismos motivos, con lo
 * comprado cambiado: prepara la entrega FUERA de la transacción —decidir si es
 * alta o renovación es una lectura— y escribe dentro de ella el pack, el pago y
 * la marca del código gastado, para que no pueda quedar un código gastado sin
 * membresía.
 *
 * Renovar alarga la que ya tiene en vez de crear otra, igual que en la compra
 * por la web: con dos, el cupo del mes se contaría sobre una y la otra no
 * serviría de nada.
 *
 * Los módulos de «Preparar documento» se piden aquí dentro y no arriba: este
 * archivo lo carga el arranque entero y aquel tira de medio backend.
 */
async function canjearMembresia({ registro, plan, userId }) {
  // eslint-disable-next-line global-require
  const prepararService = require('../preparar/preparar.service');
  // eslint-disable-next-line global-require
  const prepararRepository = require('../preparar/preparar.repository');

  const preparada = await prepararService.prepararParaCompra({ userId, plan });
  const renovada = Boolean(preparada.renovacion);

  const membresia = await licenseRepository.redeemCon({
    codeId: registro.id,
    userId,
    // El cobro que se apuntó al generar el código, dentro de la misma
    // transacción: un canje que entregue el acceso sin apuntar el dinero es el
    // agujero que esto cierra, aquí igual que en la licencia.
    pago: pagoDelCodigo({
      registro,
      contrato: { planId: plan.id, priceCents: plan.priceCents },
      userId,
    }),
    entregar: async (tx) => {
      if (preparada.renovacion) {
        const { packId, expiresAt, docsPorMes } = preparada.renovacion;
        const fila = await prepararRepository.extenderPack(packId, { expiresAt, docsPorMes }, tx);
        return { fila, enlace: { docPackId: fila.id } };
      }

      const fila = await prepararRepository.crearPack(
        {
          ...preparada.data,
          // De dónde salió el dinero, para poder cuadrarlo meses después.
          paymentMethod: registro.paymentMethod,
          paymentRef: registro.paymentRef,
          amountCents: registro.amountCents,
          note: registro.note,
          grantedById: registro.createdById,
        },
        tx,
      );
      return { fila, enlace: { docPackId: fila.id } };
    },
  });

  // Sin membresía: otra petición canjeó el mismo código un instante antes.
  if (!membresia) throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);

  logger.info(
    { userId, docPackId: membresia.id, plan: plan.code, renovada },
    'Código canjeado: membresía de documentos activada',
  );

  avisarDeLaMembresia({
    userId,
    planName: plan.name,
    docsPorMes: membresia.docsPorMes,
    expiresAt: membresia.expiresAt,
    renovada,
  });

  // Sin `connectorUrl`: una membresía no tiene nada que pegar en Claude. Se
  // devuelve con su plan para que la web pueda decir qué se activó.
  return {
    membresia: { ...membresia, plan: { code: plan.code, name: plan.name } },
    renovada,
  };
}

/**
 * Canjea un código que vende el plan «Huella IA · 20 al día» (10-dic-2026).
 * Gemelo de `canjearMembresia`: el plan y el cobro se apuntan en la misma
 * transacción que gasta el código.
 */
async function canjearHuella({ registro, plan, userId }) {
  // eslint-disable-next-line global-require
  const huellaPlanes = require('../huella/huella.planes');

  const huella = await licenseRepository.redeemCon({
    codeId: registro.id,
    userId,
    pago: pagoDelCodigo({
      registro,
      contrato: { planId: plan.id, priceCents: plan.priceCents },
      userId,
    }),
    entregar: async (tx) => ({ fila: await huellaPlanes.entregar({ userId, plan }, tx), enlace: {} }),
  });

  if (!huella) throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);

  logger.info({ userId, plan: plan.code, renovada: huella.renovada }, 'Código canjeado: plan de Huella activado');

  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then((usuario) =>
      usuario?.email
        ? sendMail({
            to: usuario.email,
            ...plantillas.huellaReady({
              buyerEmail: usuario.email,
          firstName: usuario.firstName,
              planName: plan.name,
              topeDiario: huella.topeDiario,
              expiresAt: huella.expiresAt,
              via: 'codigo',
              renovada: huella.renovada,
            }),
          })
        : null,
    )
    .catch((error) => logger.error({ err: error, userId }, 'No se pudo enviar el correo del canje de Huella'));

  return {
    huella: { topeDiario: huella.topeDiario, expiresAt: huella.expiresAt, plan: { code: plan.code, name: plan.name } },
    renovada: huella.renovada,
  };
}

/**
 * Canjea un código que vende un plan de Epicuro.ai, Estándar o Power
 * (11-dic-2026). Gemelo de `canjearHuella`: el plan y el cobro se apuntan en la
 * misma transacción que gasta el código. Epicuro lo ve al preguntar por el
 * correo (`acostaia.planes.deCorreo`).
 */
async function canjearEpicuro({ registro, plan, userId }) {
  // eslint-disable-next-line global-require
  const acostaiaPlanes = require('../acostaia/acostaia.planes');

  const epicuro = await licenseRepository.redeemCon({
    codeId: registro.id,
    userId,
    pago: pagoDelCodigo({
      registro,
      contrato: { planId: plan.id, priceCents: plan.priceCents },
      userId,
    }),
    entregar: async (tx) => ({ fila: await acostaiaPlanes.entregar({ userId, plan }, tx), enlace: {} }),
  });

  if (!epicuro) throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);

  logger.info({ userId, plan: plan.code, renovada: epicuro.renovada }, 'Código canjeado: plan de Epicuro activado');

  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then((usuario) =>
      usuario?.email
        ? sendMail({
            to: usuario.email,
            ...plantillas.epicuroReady({
              buyerEmail: usuario.email,
          firstName: usuario.firstName,
              planName: plan.name,
              expiresAt: epicuro.expiresAt,
              via: 'codigo',
              renovada: epicuro.renovada,
            }),
          })
        : null,
    )
    .catch((error) => logger.error({ err: error, userId }, 'No se pudo enviar el correo del canje de Epicuro'));

  return {
    epicuro: { nivel: epicuro.nivel, expiresAt: epicuro.expiresAt, plan: { code: plan.code, name: plan.name } },
    renovada: epicuro.renovada,
  };
}

/** Mismo mensaje para código inexistente, ya usado o anulado: no se filtra cuál. */
function codigoInvalido(code = ERROR_CODES.LICENSE_CODE_INVALID) {
  return new AppError('Ese código no es válido o ya se usó.', { statusCode: 400, code });
}

/**
 * Lo que el plan define para una licencia: cuánto dura y con qué topes.
 *
 * Se lee UNA vez, al emitirla, y se copia a la licencia. Si mañana subes o bajas
 * los límites del plan, quien ya compró conserva los suyos: es lo que contrató.
 *
 * LA DURACIÓN SALE DEL PLAN, NO DEL .env
 * ---------------------------------------
 * Antes había dos fuentes: la compra por la web usaba `plan.durationDays` y el
 * canje de un código de activación usaba `LICENSE_DURATION_DAYS`. Con la
 * variable a 0, cada código que se repartía —a un cliente que pagó por
 * transferencia, a un colega, a un alumno de cortesía— entregaba acceso
 * VITALICIO de un producto que se vende por trimestres, y no había forma de
 * notarlo salvo mirando la fila en la base de datos.
 *
 * Ahora manda el plan y solo el plan. La variable de entorno queda como último
 * recurso, para un producto que no tenga plan asociado.
 */
async function contratoDelProducto(productCode, { pareja = false } = {}) {
  // Tesis en pareja (10-dic-2026): su plan es un segundo plan del mismo producto,
  // con sus topes (al doble). Sin él, el del producto, que da los días y topes de
  // siempre; y el plan de un producto, a secas, es SIEMPRE el que no es de pareja.
  const delaPareja = pareja
    ? await prisma.plan.findFirst({
        where: { kind: 'LICENSE', productCode, pareja: true },
        orderBy: { active: 'desc' },
        select: { id: true },
      })
    : null;
  const plan = await prisma.plan.findFirst({
    where: delaPareja ? { id: delaPareja.id } : { kind: 'LICENSE', productCode, active: true, pareja: false },
    select: {
      id: true,
      name: true,
      priceCents: true,
      durationDays: true,
      mcpCallsPerDay: true,
      mcpCallsPerMonth: true,
      mcpCostCentsPerMonth: true,
      mcpCallsTotal: true,
      mcpCostCentsTotal: true,
      mcpDelivery: true,
      // La IA del primer mes que regala (17-dic-2026), también por código.
      incluyeEpicuro: true,
    },
  });

  return {
    /** Fila del plan. Null si el producto no tiene ninguno: entonces no hay pago que registrar. */
    planId: plan?.id ?? null,
    /** Precio de catálogo, que es lo que se cobra salvo que se diga otra cosa. */
    priceCents: plan?.priceCents ?? 0,
    /** Cómo se llama lo comprado, para poder nombrarlo en el correo de entrega. */
    nombre: plan?.name ?? 'Método de tesis',
    /** Días de acceso. 0 = sin caducidad. */
    durationDays: plan?.durationDays ?? env.LICENSE_DURATION_DAYS,
    /** Se separan porque se vuelcan tal cual en la fila de la licencia. */
    topes: {
      callsPerDay: plan?.mcpCallsPerDay ?? 0,
      callsPerMonth: plan?.mcpCallsPerMonth ?? 0,
      costCentsPerMonth: plan?.mcpCostCentsPerMonth ?? 0,
      callsLimitTotal: plan?.mcpCallsTotal ?? 0,
      costCentsLimitTotal: plan?.mcpCostCentsTotal ?? 0,
      delivery: plan?.mcpDelivery ?? 'INSTRUCTIONS',
    },
    /** El plan de Epicuro que regala con la primera compra, o null. */
    incluyeEpicuro: plan?.incluyeEpicuro ?? null,
  };
}

/**
 * El código, si todavía se puede canjear. Si no, el mismo error que da el canje.
 *
 * Lo usan el canje y la página «Activar mi acceso» del botón del correo, que
 * tiene que decir lo mismo antes de pedir nada.
 */
async function buscarCanjeable(code, userId) {
  const normalizado = normalizarCodigo(code);
  const registro = await licenseRepository.findCodeByHash(hashToken(normalizado));

  if (!registro) throw codigoInvalido();

  if (registro.status === 'REDEEMED') {
    // Al volver de Google el alta puede haber activado ya esta misma venta.
    if (userId && registro.redeemedById === userId) return registro;
    throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);
  }

  if (registro.status === 'VOID') throw codigoInvalido();

  if (registro.expiresAt && registro.expiresAt <= new Date()) {
    throw new AppError('Ese código caducó. Escríbenos y te damos uno nuevo.', {
      statusCode: 400,
      code: ERROR_CODES.LICENSE_CODE_INVALID,
    });
  }

  return registro;
}

/** Canje compartido por el comprador y la entrega al generar. */
async function canjearRegistro({ userId, registro, adjuntarGuia = false }) {
  // ¿Ya tiene este producto? Se mira antes que el contrato porque una tesis en
  // pareja (10-dic-2026) se renueva con los topes de pareja aunque el código
  // sea individual: su compañero sigue ahí. El porqué de renovar, más abajo.
  const vigente = await prisma.license.findFirst({
    where: {
      userId,
      productCode: registro.productCode,
      status: { not: 'REVOKED' },
      acostaiaDeId: null, parejaDeId: null,
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, expiresAt: true, pareja: true },
  });
  const pareja = Boolean(registro.pareja || vigente?.pareja);

  // Duración y topes salen del plan del producto, igual que en una compra,
  // salvo que la venta pactara otro plazo: entonces manda el del código.
  const delPlan = await contratoDelProducto(registro.productCode, { pareja });
  const contrato = registro.durationDays
    ? { ...delPlan, durationDays: registro.durationDays }
    : delPlan;

  // No todo lo que se vende por código es una licencia del conector: las
  // membresías de «Preparar documento» también, y entregan documentos al mes
  // en vez de una URL. Solo se mira cuando no hay plan de licencia, así que
  // los productos de siempre siguen el camino de siempre.
  if (!contrato.planId) {
    const plan = await planDeMembresia(registro.productCode);
    if (plan) {
      const pactado = registro.durationDays
        ? { ...plan, durationDays: registro.durationDays }
        : plan;
      const membresia =
        plan.kind === 'HUELLA'
          ? await canjearHuella({ registro, plan: pactado, userId })
          : plan.kind === 'EPICURO'
            ? await canjearEpicuro({ registro, plan: pactado, userId })
            : await canjearMembresia({ registro, plan: pactado, userId });
      await etiquetarCliente(userId, registro.pais);
      return membresia;
    }
  }

  const pago = pagoDelCodigo({ registro, contrato, userId });

  // ¿Ya tiene este producto? Entonces el código RENUEVA: se le alarga la
  // licencia que tiene en vez de emitirle otra, igual que en la compra por la
  // web (`prepareForPurchase`). Antes el canje creaba siempre una nueva y el
  // comprador se quedaba con dos licencias activas y dos conectores del
  // mismo método, el segundo sin su tesis dentro.
  //
  // Una revocada no cuenta: canjear no deshace una revocación por uso
  // compartido. En ese caso se emite una limpia, como hasta ahora.
  // Sin el conector de AcostaIA atado a una compra: renovar es de la comprada.
  // (`vigente` se buscó arriba.)
  if (vigente) {
    // Desde su caducidad si aún no llegó, y desde hoy si ya pasó. Una licencia
    // sin caducidad se queda sin ella: canjear no puede empeorar lo que tenía.
    const sinCaducidad = vigente.expiresAt === null;
    const desde = vigente.expiresAt > new Date() ? vigente.expiresAt : new Date();
    const expiresAt =
      sinCaducidad || !(contrato.durationDays > 0) ? null : addDays(desde, contrato.durationDays);

    const renovada = await licenseRepository.redeemCon({
      codeId: registro.id,
      userId,
      pago,
      entregar: async (tx) => ({
        fila: await licenseRepository.extend(vigente.id, { expiresAt, topes: contrato.topes, pareja }, tx),
        enlace: { licenseId: vigente.id },
      }),
    });

    if (!renovada) throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);

    await etiquetarCliente(userId, registro.pais);

    logger.info(
      { userId, licenseId: vigente.id, producto: registro.productCode },
      'Código canjeado: licencia renovada',
    );

    avisarDeLaRenovacion({ userId, planName: contrato.nombre, expiresAt: renovada.expiresAt, adjuntarGuia });

    // Sin `connectorUrl`: su URL de siempre sigue valiendo. Y sin premio de
    // referido, que es por traer a alguien nuevo.
    return {
      license: { ...renovada, productName: contrato.nombre },
      connectorUrl: null,
      renovada: true,
    };
  }

  const token = generateOpaqueToken(32);
  const { regalo: iaRegalada, ...licencia } = (await licenseRepository.redeem({
    codeId: registro.id,
    // El cobro que se apuntó al generar el código. Se pasa al repositorio para
    // que el pago nazca dentro de la misma transacción que la licencia: o
    // quedan las dos cosas o no queda ninguna. Un canje que entregara el
    // acceso sin apuntar el dinero es exactamente el agujero que esto cierra.
    pago,
    datosLicencia: {
      userId,
      productCode: registro.productCode,
      tokenHash: hashToken(token),
      tokenHint: token.slice(0, 8),
      expiresAt:
        contrato.durationDays > 0 ? addDays(new Date(), contrato.durationDays) : null,
      ...contrato.topes,
      pareja,
    },
    // El mes de IA que regala el producto (17-dic-2026), igual que en la compra
    // por la web: solo si es su primera licencia de este producto.
    regalo: contrato.incluyeEpicuro
      ? (tx) => regalarIa({ tx, userId, productCode: registro.productCode, codigo: contrato.incluyeEpicuro })
      : null,
  })) ?? {};

  // Sin licencia: otra petición canjeó el mismo código un instante antes.
  if (!licencia.id) throw codigoInvalido(ERROR_CODES.LICENSE_CODE_USED);

  // Quien canjea el código de un administrador de país queda como cliente suyo.
  await etiquetarCliente(userId, registro.pais);

  logger.info(
    { userId, licenseId: licencia.id, producto: registro.productCode },
    'Código canjeado: licencia activada',
  );

  const url = urlDelConector(token);

  // El mismo correo que recibe quien compra por la web. Un canje es una
  // entrega igual que un cobro, y la URL solo existe en este instante: si no
  // sale ahora, el único sitio donde queda es la pantalla que el comprador
  // tiene delante.
  avisarDeLaEntrega({
    userId,
    planName: contrato.nombre,
    connectorUrl: url,
    adjuntarGuia,
    expiresAt: licencia.expiresAt,
  });

  if (iaRegalada) avisarDeLaIaRegalada({ userId, planName: contrato.nombre, expiresAt: iaRegalada.expiresAt });

  // Un código VENDIDO es una compra: si llegó invitado, se reparten los días
  // del referido. Una cortesía no (no trajo a nadie que pagara).
  if (pago) referidosService.premiarCompra({ userId, licenseId: licencia.id });

  // Con el nombre de venta: la pantalla del canje dice «Tu acceso a … está
  // activo», y sin esto ponía el código interno del producto.
  return { license: { ...licencia, productName: contrato.nombre }, connectorUrl: url };
}

/**
 * El mes de IA que regala el producto canjeado (`incluyeEpicuro`, 17-dic-2026),
 * dentro de la transacción del canje. Null si no le toca (ver
 * `acostaia.planes.regalar`) o si el código no es de un plan de Epicuro.
 */
async function regalarIa({ tx, userId, productCode, codigo }) {
  // eslint-disable-next-line global-require
  const acostaiaPlanes = require('../acostaia/acostaia.planes');
  const plan = await tx.plan.findUnique({ where: { code: codigo } });
  if (!acostaiaPlanes.esPlanDeEpicuro(plan)) {
    logger.warn({ productCode, incluyeEpicuro: codigo }, 'El plan incluido no es de Epicuro: no se entrega');
    return null;
  }
  return acostaiaPlanes.regalar({ userId, plan, productCode }, tx);
}

/** El correo de la IA regalada, aparte del de la licencia, como en la compra por la web. */
function avisarDeLaIaRegalada({ userId, planName, expiresAt }) {
  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then((usuario) =>
      usuario?.email
        ? sendMail({
            to: usuario.email,
            ...plantillas.epicuroReady({
              buyerEmail: usuario.email,
              firstName: usuario.firstName,
              planName,
              expiresAt,
              via: 'codigo',
              renovada: false,
            }),
          })
        : null,
    )
    .catch((error) => logger.error({ err: error, userId }, 'No se pudo enviar el correo de la IA regalada'));
}

/**
 * El plan de «Preparar documento» que vende un código, o null si no vende uno.
 *
 * Un código de activación guarda en `productCode` el código del grupo de
 * licencia. Las membresías de documentos no licencian nada —no tienen conector
 * ni capítulos, así que tampoco tienen `productCode`— y se reconocen por el
 * `code` de su plan, que es lo que manda el panel al generarlas.
 *
 * Se mira SOLO cuando no hay plan de licencia para ese código, así que los
 * productos de siempre se resuelven exactamente igual que antes.
 *
 * No se exige que el plan siga activo: un código vendido en enero se canjea en
 * marzo aunque la membresía se haya retirado del catálogo entre medias. Lo que
 * se compró, se entrega.
 */
function planDeMembresia(productCode) {
  return prisma.plan.findFirst({
    // HUELLA (10-dic-2026): el plan «Huella IA · 20 al día» también se vende por
    // código y, como la membresía, no licencia nada. Ver `canjearHuella`.
    // EPICURO (11-dic-2026): los planes Estándar y Power, igual. Ver `canjearEpicuro`.
    where: { code: productCode, kind: { in: ['DOCUMENTO', 'HUELLA', 'EPICURO'] } },
    select: {
      id: true,
      code: true,
      name: true,
      kind: true,
      // El nivel de Epicuro (ESTANDAR o POWER): `acostaia.planes.entregar` lo lee de aquí.
      productCode: true,
      words: true,
      priceCents: true,
      durationDays: true,
      docsPorMes: true,
    },
  });
}

/**
 * Al cliente, cuando su código le entrega una membresía de documentos.
 *
 * Gemelo de `avisarDeLaEntrega`: sin await, porque un fallo del correo no puede
 * deshacer una membresía que en la base ya está activa.
 */
function avisarDeLaMembresia({ userId, planName, docsPorMes, expiresAt, renovada }) {
  prisma.user
    .findUnique({ where: { id: userId }, select: { email: true, firstName: true } })
    .then((usuario) => {
      if (!usuario?.email) return null;

      return sendMail({
        to: usuario.email,
        ...plantillas.documentosReady({
          buyerEmail: usuario.email,
          firstName: usuario.firstName,
          planName,
          docsPorMes,
          expiresAt,
          via: 'codigo',
          renovada,
        }),
      });
    })
    .catch((error) => {
      logger.error({ err: error, userId }, 'No se pudo enviar el correo del canje de la membresía');
    });
}

/** La cuenta por reclamar de Hotmart espera el alta real o la entrada con Google. */
async function tieneCuentaYa(email) {
  try {
    const usuario = await userRepository.findByEmail(email);
    if (!usuario) return false;
    return !(await userRepository.findPorReclamar(email));
  } catch (error) {
    logger.error({ err: error }, 'No se pudo mirar si el comprador ya tiene cuenta');
    return false;
  }
}

const fechaCorta = (fecha) =>
  new Intl.DateTimeFormat('es-PE', { dateStyle: 'medium', timeZone: 'America/Lima' }).format(fecha);

/**
 * Los compradores que ya tienen lo que se les va a vender (7-dic-2026).
 *
 * Dos casos, con un detalle por correo:
 * - Un código del mismo producto sin canjear y sin caducar: se bloquea siempre.
 *   Ese código ya hace lo mismo; si se quiere otro, se anula antes.
 * - Una licencia del producto no revocada: se bloquea salvo que el
 *   administrador marque `esRenovacion`, porque canjear otro código alarga ese
 *   acceso en vez de dar uno nuevo. El campo `body.esRenovacion` es lo que el
 *   panel mira para ofrecer la casilla.
 */
async function quienesYaLoTienen({ producto, correos, esRenovacion }) {
  if (correos.length === 0) return [];
  const ahora = new Date();

  const [pendientes, licencias] = await Promise.all([
    prisma.activationCode.findMany({
      where: {
        productCode: producto,
        buyerEmail: { in: correos },
        status: 'AVAILABLE',
        OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }],
      },
      select: { buyerEmail: true, hint: true },
    }),
    esRenovacion
      ? []
      : prisma.license.findMany({
          where: {
            productCode: producto,
            status: { not: 'REVOKED' },
            acostaiaDeId: null, parejaDeId: null,
            user: { email: { in: correos } },
          },
          select: { expiresAt: true, user: { select: { email: true } } },
        }),
  ]);

  const detalles = [];
  for (const correo of correos) {
    const igual = (otro) => otro?.toLowerCase() === correo.toLowerCase();

    const codigo = pendientes.find((p) => igual(p.buyerEmail));
    if (codigo) {
      detalles.push({
        field: 'body.buyerEmails',
        message: `${correo} ya tiene un código de este producto sin canjear (…${codigo.hint}). Anúlalo antes si quieres darle otro.`,
      });
      continue;
    }

    const licencia = licencias.find((l) => igual(l.user?.email));
    if (licencia) {
      const plazo = !licencia.expiresAt
        ? 'sin caducidad'
        : licencia.expiresAt > ahora
          ? `vence el ${fechaCorta(licencia.expiresAt)}`
          : `venció el ${fechaCorta(licencia.expiresAt)}`;
      detalles.push({
        field: 'body.esRenovacion',
        message: `${correo} ya tiene este acceso (${plazo}). Si es una renovación, marca «Es renovación».`,
      });
    }
  }
  return detalles;
}

function avisarDelCodigo({ buyerEmail, planName, conector = true, activacionFallida = false }) {
  // Con el conector va también la guía de instalación en PDF (26-oct): quien
  // recibe el código es un cliente nuevo y lo primero que necesita es instalarlo.
  return Promise.all([
    conector ? guiaDeInstalacion() : Promise.resolve([]),
    tieneCuentaYa(buyerEmail),
  ])
    .then(([attachments, tieneCuenta]) =>
      sendMail({
        to: buyerEmail,
        ...plantillas.activationCode({ buyerEmail, planName, conector, tieneCuenta, activacionFallida }),
        attachments,
      }),
    )
    .catch((error) => {
      logger.error(
        { err: error, buyerEmail },
        'No se pudo enviar el aviso de acceso al comprador',
      );
    });
}

/** Avisa de la compra, un correo a la vez para no saturar el SMTP. */
async function avisarDeLosCodigos({ envios, planName, conector = true }) {
  for (const { email, activacionFallida } of envios) {
    await avisarDelCodigo({ buyerEmail: email, planName, conector, activacionFallida });
  }
}

/** Moneda de los cobros de fuera de la web: los precios se anuncian en soles. */
const MONEDA = 'PEN';

/**
 * El pago que hay que apuntar al canjear un código, o null si no hay ninguno.
 *
 * POR QUÉ EL PAGO NACE AQUÍ Y NO AL GENERAR EL CÓDIGO
 * ----------------------------------------------------
 * Un pago cuelga de una cuenta, y cuando el código se genera esa cuenta todavía
 * no existe: quien pagó por Western Union puede tardar días en registrarse. El
 * dinero se apunta en el código —que es donde el administrador lo sabe— y el
 * pago se materializa en el canje, que es el primer momento en que hay un
 * usuario al que colgárselo.
 *
 * La consecuencia hay que tenerla presente: una venta cobrada cuyo código nunca
 * se canjea no aparece en las cifras. Por eso la tabla de códigos del panel
 * enseña el importe junto al estado, que es donde se ve ese dinero en el aire.
 *
 * Devuelve null —y entonces no se apunta nada— en tres casos: una cortesía, un
 * código de los antiguos (sin estos campos) y un producto sin plan activo, que
 * no tiene precio ni fila a la que referirse.
 */
function pagoDelCodigo({ registro, contrato, userId }) {
  const metodo = registro.paymentMethod;

  if (!metodo || metodo === 'CORTESIA') return null;
  if (!contrato.planId) return null;

  const importe = registro.amountCents ?? contrato.priceCents;
  if (!importe || importe <= 0) return null;

  return {
    userId,
    planId: contrato.planId,
    provider: metodo,
    // La pareja (provider, providerOrderId) es única. El id del código sirve de
    // referencia y además impide que un mismo código apunte dos cobros.
    providerOrderId: registro.id,
    providerCaptureId: registro.paymentRef || registro.id,
    status: 'PAID',
    amountCents: importe,
    currency: MONEDA,
    payerEmail: registro.buyerEmail,
    // Mismo papel que en un Yape: es lo que permite cuadrarlo con el extracto.
    operationCode: registro.paymentRef,
    paidAt: new Date(),
    // Quién dio por bueno el cobro. No lo revisó una pantalla: lo cobró una
    // persona, la misma que generó el código.
    reviewedById: registro.createdById,
    reviewedAt: new Date(),
    rawResponse: JSON.stringify({
      via: 'CODIGO_DE_ACTIVACION',
      codigo: registro.hint,
      nota: registro.note,
      generadoEn: registro.createdAt,
    }),
  };
}

/**
 * Emisiones de administrador en vuelo, por usuario.
 *
 * Ver `ensureForAdmin`: evita que dos peticiones simultáneas del mismo
 * administrador emitan dos licencias del mismo producto.
 */
const emisionesDeAdmin = new Map();

/** El trabajo de `ensureForAdmin`, ya sin el cerrojo. */
/**
 * Por qué se revocó la licencia del administrador.
 *
 * Se guarda como texto y se vuelve a leer: es lo que distingue una licencia que
 * el propio sistema apagó al retirar el producto de otra que se revocó a mano.
 * Solo las primeras se vuelven a encender si el producto regresa al catálogo;
 * deshacer una decisión tomada a mano sería peor que no arreglar nada.
 */
const RETIRADO_DEL_CATALOGO = 'Producto retirado del catálogo.';

async function emitirParaAdmin(userId, email) {
  const planes = await prisma.plan.findMany({
    where: { kind: 'LICENSE', active: true, productCode: { not: null } },
    select: { productCode: true, soloPara: true },
  });

  // Un producto en prueba solo existe para los administradores de su lista. Para
  // los demás ni se emite ni se revoca nada: nunca lo tuvieron. Si alguien sale
  // de la lista, su licencia se apaga como la de un producto retirado, y vuelve
  // si lo vuelven a poner. Ver `billing/plan.visibilidad`.
  const productos = [
    ...new Set(planes.filter((plan) => visiblePara(plan, email)).map((plan) => plan.productCode)),
  ];

  // Sin catálogo NO se sale antes: si se retiró el último producto, lo que hay
  // que hacer es precisamente apagar las licencias que quedaron sueltas.

  const yaTiene = await prisma.license.findMany({
    where: { userId, productCode: { in: productos } },
    select: { productCode: true },
  });

  const faltan = productos.filter(
    (producto) => !yaTiene.some((licencia) => licencia.productCode === producto),
  );

  const emitidas = [];

  for (const productCode of faltan) {
    const contrato = await contratoDelProducto(productCode);
    const token = generateOpaqueToken(32);

    // Los topes no se pasan: el esquema los deja en cero, y cero es sin tope.
    const licencia = await licenseRepository.create({
      userId,
      productCode,
      tokenHash: hashToken(token),
      tokenHint: token.slice(0, 8),
      expiresAt: null,
      delivery: contrato.topes.delivery,
    });

    logger.info(
      { userId, licenseId: licencia.id, producto: productCode },
      'Licencia de administrador emitida: permanente y sin cobro',
    );

    // El token en claro solo existe aquí. Si el correo no sale, al
    // administrador le queda «Nueva URL» en su panel, como a cualquiera.
    avisarDeLaEntrega({
      userId,
      planName: contrato.nombre,
      connectorUrl: urlDelConector(token),
      expiresAt: null,
    });

    emitidas.push(licencia);
  }

  // Y al revés: lo que se retiró del catálogo se apaga.
  //
  // Sin esto, retirar un producto dejaba al dueño con su conector en pantalla,
  // ofreciéndole generar una URL nueva para algo que ya no vende. La licencia se
  // revoca en vez de borrarse porque el producto puede volver, y porque borrarla
  // se llevaría por delante su rastro de uso.
  //
  // Solo toca las del ADMINISTRADOR. A quien compró ese producto antes de que se
  // retirara no se le quita nada: retirar un plan es dejar de venderlo, no
  // quitarle lo pagado a nadie.
  const { count: apagadas } = await prisma.license.updateMany({
    where: {
      userId,
      status: 'ACTIVE',
      productCode: { notIn: productos },
    },
    data: { status: 'REVOKED', revokedAt: new Date(), revokedReason: RETIRADO_DEL_CATALOGO },
  });

  // Si el producto vuelve, vuelve su licencia. Solo las que apagó esto: una
  // revocada a mano se queda como está.
  const { count: reencendidas } = await prisma.license.updateMany({
    where: {
      userId,
      status: 'REVOKED',
      revokedReason: RETIRADO_DEL_CATALOGO,
      productCode: { in: productos },
    },
    data: { status: 'ACTIVE', revokedAt: null, revokedReason: null },
  });

  if (apagadas > 0 || reencendidas > 0) {
    logger.info(
      { userId, apagadas, reencendidas },
      'Licencias del administrador ajustadas al catálogo vigente',
    );
  }

  return emitidas;
}

const licenseService = {
  /** Un registro por producto al darse de alta; no consume renovaciones adicionales. */
  async activarPorCorreo({ userId, email, excluirProductos = [] }) {
    const correo = email.trim().toLowerCase();
    if (!correo || correo.endsWith('.invalid')) return [];
    const registros = await licenseRepository.findAvailableByEmail(correo);
    const productos = new Set(excluirProductos);
    const activados = [];
    for (const registro of registros) {
      if (productos.has(registro.productCode)) continue;
      // Incluso si falla, no se intenta otro del mismo producto por accidente.
      productos.add(registro.productCode);
      try {
        await canjearRegistro({ userId, registro, adjuntarGuia: true });
        activados.push(registro.id);
      } catch (error) {
        logger.error({ err: error, userId, codeId: registro.id }, 'No se pudo activar una compra pendiente tras el alta');
      }
    }
    return activados;
  },

  /** Registra la venta como códigos internos; entrega el acceso y avisa por correo. */
  async generateCodes({
    cantidad = 1,
    productCode,
    buyerEmail,
    buyerEmails,
    note,
    createdById,
    expiresAt,
    paymentMethod = 'CORTESIA',
    paymentRef,
    amountCents,
    // Plazo pactado en esta venta. Sin él, el canje usa el del plan.
    durationDays,
    // El país del administrador que los emite. Nulo = de la casa.
    pais = null,
    // El sorteo los apaga: allí el correo no se comprueba —lo pidió así el
    // administrador— y el ganador recibe su propio correo, no el de una compra.
    revisarBuzon = true,
    avisar = true,
    // Solo el panel lo enciende: no deja venderle a alguien lo que ya tiene.
    // El sorteo no pasa por aquí: su ganador recibe el premio igual.
    revisarRepetidos = false,
    // El administrador confirma que es una renovación: el canje alargará el
    // acceso que ya tiene (ver `redeemCode`), así que la licencia no estorba.
    esRenovacion = false,
    // Tesis en pareja (10-dic-2026): el canje deja añadir un compañero. Solo en
    // un método de tesis; el esquema y aquí lo comprueban.
    pareja = false,
  }) {
    const producto = productCode ?? env.LICENSE_PRODUCT_CODE;
    if (pareja && !esTesisDelMetodo(producto)) {
      throw new ValidationError(
        [{ field: 'body.pareja', message: 'La tesis en pareja es solo para el método de tesis.' }],
        'La tesis en pareja es solo para el método de tesis.',
      );
    }
    // Se lee siempre, no solo cuando hay que mandar correo: de aquí sale el
    // precio con el que se apunta el cobro.
    const contrato = await contratoDelProducto(producto, { pareja });

    // ¿Lo que se vende es una membresía de «Preparar documento»? Entonces el
    // precio y el nombre salen de SU plan: `contratoDelProducto` solo mira los
    // de licencia, y sin esto el código se habría apuntado a cero soles y a
    // nombre del método de tesis. Ver `planDeMembresia`.
    const membresia = contrato.planId ? null : await planDeMembresia(producto);
    const vendido = membresia
      ? { planId: membresia.id, priceCents: membresia.priceCents, nombre: membresia.name }
      : contrato;

    const cortesia = paymentMethod === 'CORTESIA';
    // Un regalo no cobra nada. Y si no se dijo cuánto, se cobró el precio de la
    // web: es lo que ocurre en la práctica y evita teclear la cifra dos veces.
    const cobrado = cortesia ? null : (amountCents ?? vendido.priceCents);

    // Un correo repetido en la lista es un pegado doble, no dos ventas: quien
    // compra dos va con `cantidad`.
    const normalizarCorreo = (correo) => correo?.trim().toLowerCase() || null;
    const compradores = buyerEmails?.length
      ? [...new Set(buyerEmails.map(normalizarCorreo))]
      : [normalizarCorreo(buyerEmail)];

    // El esquema ya descartó las erratas; aquí se pregunta al DNS si el dominio
    // recibe correo. `zz@hou.com` tiene forma perfecta, no se parece a ningún
    // proveedor y no tiene buzones: sin esto el código se cobra y no llega.
    // Antes de crear nada, para que no quede una venta a medias.
    const sinBuzon = revisarBuzon
      ? (await revisarCorreos(compradores.filter(Boolean))).filter((revision) => revision.problema)
      : [];
    if (sinBuzon.length > 0) {
      throw new ValidationError(
        sinBuzon.map((revision) => ({
          field: 'body.buyerEmails',
          message: `${revision.correo}: ${revision.problema}`,
        })),
        'Hay correos que no pueden recibir el aviso de su acceso.',
      );
    }

    if (revisarRepetidos) {
      const repetidos = await quienesYaLoTienen({
        producto,
        correos: compradores.filter(Boolean),
        esRenovacion,
      });
      if (repetidos.length > 0) {
        throw new ValidationError(repetidos, 'Hay compradores que ya tienen este producto.');
      }
    }

    const codigos = [];
    const ids = [];
    const filas = [];
    const envios = [];

    for (const comprador of compradores) {
      const suyos = [];

      for (let i = 0; i < cantidad; i += 1) {
        const codigo = generarCodigo();
        codigos.push(codigo);
        suyos.push(codigo);

        // El identificador se genera aquí y no en la base de datos porque
        // `createMany` no devuelve las filas creadas, y hace falta saber a qué
        // código enganchar el comprobante que suba el administrador justo después.
        const id = crypto.randomUUID();
        ids.push(id);

        filas.push({
          id,
          codeHash: hashToken(codigo),
          // Los últimos 4 caracteres bastan para reconocerlo en el panel.
          hint: codigo.slice(-4),
          productCode: producto,
          buyerEmail: comprador,
          note,
          createdById,
          expiresAt,
          paymentMethod,
          paymentRef: paymentRef || null,
          amountCents: cobrado,
          durationDays: durationDays ?? null,
          pais,
          pareja: Boolean(pareja),
        });
      }

      envios.push({ email: comprador, codes: suyos, activado: false, tieneCuenta: false, activacionFallida: false });
    }

    // Todas las filas en una sola escritura: o se crea la venta entera o nada,
    // y no queda media lista con códigos y la otra media sin ellos.
    await licenseRepository.createCodes(filas);

    // Solo la primera unidad por comprador; las adicionales quedan pendientes
    // para revisión y no renuevan automáticamente.
    for (const envio of envios) {
      if (!envio.email) continue;
      try {
        envio.tieneCuenta = await tieneCuentaYa(envio.email);
        if (!envio.tieneCuenta) continue;
        const usuario = await userRepository.findByEmail(envio.email);
        const registro = await buscarCanjeable(envio.codes[0]);
        await canjearRegistro({ userId: usuario.id, registro, adjuntarGuia: true });
        envio.activado = true;
      } catch (error) {
        // El repositorio revierte código, entrega y pago juntos si falla el canje.
        // La venta sigue pendiente; el panel avisa del fallo sin entregar códigos.
        envio.activacionFallida = true;
        logger.error({ err: error, buyerEmail: envio.email }, 'No se pudo activar automáticamente el código');
      }
    }
    logger.info(
      {
        cantidad,
        producto,
        compradores: compradores.length,
        buyerEmail: compradores.length === 1 ? compradores[0] : undefined,
        paymentMethod,
        amountCents: cobrado,
      },
      'Códigos de activación generados',
    );

    const conCorreo = envios.filter((envio) => envio.email && !envio.activado);
    if (avisar && conCorreo.length > 0) {
      // El nombre del plan sale del mismo sitio que en una compra, para que el
      // comprador lea lo mismo que vio en la web al pagar.
      // Sin conector cuando lo vendido son documentos: a ese comprador no le
      // va a llegar ninguna URL, y anunciársela es dejarlo esperando.
      avisarDeLosCodigos({
        envios: conCorreo,
        planName: vendido.nombre,
        expiresAt,
        conector: !membresia,
      });
    }

    return {
      productCode: producto,
      codes: codigos,
      // Los identificadores viajan para que el panel pueda adjuntarle el
      // comprobante al código recién creado, si el administrador subió uno.
      ids,
      enviadoA: compradores.length === 1 ? compradores[0] : null,
      // Qué códigos le tocaron a quién. Con una lista es lo único que permite
      // contestar a «no me llegó» sin rehacer la venta.
      envios,
      // Lo que se apuntó como cobro, para que el panel lo confirme en pantalla.
      // Un importe de cero se anuncia como lo que es —nada—, porque es lo que
      // hará el canje: sin dinero no se apunta ningún pago.
      cobro: cortesia || !cobrado ? null : { paymentMethod, amountCents: cobrado },
    };
  },

  /**
   * Guarda el comprobante de una venta cobrada fuera de la web.
   *
   * Es opcional a propósito: una cortesía no tiene captura, y una transferencia
   * que ya se vio en el extracto tampoco la necesita. Cuando la hay, es lo que
   * permite reconstruir meses después de dónde salió ese dinero, que es
   * exactamente lo que se pregunta cuando algo no cuadra.
   *
   * La imagen va a la misma carpeta que los comprobantes de Yape: es el mismo
   * tipo de dato con el mismo problema —pesa, hay que conservarla y no debe
   * vivir en la base de datos—, así que no merecía un almacén propio.
   */
  async adjuntarComprobante(id, buffer) {
    const codigo = await prisma.activationCode.findUnique({
      where: { id },
      select: { id: true, proofPath: true },
    });
    if (!codigo) throw new NotFoundError('Ese código no existe.');

    const guardado = await proofStorage.guardar(buffer, { paymentId: `codigo-${id}` });

    // Si ya tenía una, se sustituye y la anterior se borra: dos capturas del
    // mismo cobro solo sirven para dudar de cuál era la buena.
    if (codigo.proofPath) await proofStorage.borrar(codigo.proofPath);

    await prisma.activationCode.update({
      where: { id },
      data: { proofPath: guardado.path, proofMime: guardado.mime },
    });

    logger.info({ codeId: id }, 'Comprobante adjuntado a un código de activación');
    return { mime: guardado.mime };
  },

  /** La imagen del comprobante, para verla en el panel. */
  async comprobanteDe(id) {
    const codigo = await prisma.activationCode.findUnique({
      where: { id },
      select: { proofPath: true, proofMime: true },
    });

    if (!codigo?.proofPath) throw new NotFoundError('Ese código no tiene comprobante.');

    return { buffer: await proofStorage.leer(codigo.proofPath), mime: codigo.proofMime };
  },

  /**
   * Lo que enseña la página «Activar mi acceso» antes de pedir nada (26-oct):
   * a qué correo se mandó el código y qué entrega. Falla igual que el canje si
   * el código no sirve.
   */
  async vistaDelCodigo(code) {
    const registro = await buscarCanjeable(code);
    const contrato = await contratoDelProducto(registro.productCode, { pareja: registro.pareja });
    const membresia = contrato.planId ? null : await planDeMembresia(registro.productCode);

    return {
      email: registro.buyerEmail ?? null,
      productCode: registro.productCode,
      producto: membresia?.name ?? contrato.nombre,
      conector: !membresia,
      ...(membresia?.kind === 'HUELLA' && { huella: true }),
      ...(membresia?.kind === 'EPICURO' && { epicuro: true }),
    };
  },

  /**
   * Canjea un código y entrega la licencia con su URL de conector.
   *
   * La URL lleva el token dentro, así que el comprador puede verla y, si quiere,
   * reenviarla. Eso no se puede impedir; se detecta después por el patrón de uso
   * (ver `license.detector.js`) y se corta revocando.
   */
  async redeemCode({ userId, code }) {
    const registro = await buscarCanjeable(code, userId);
    if (registro.status === 'REDEEMED') return { yaActivado: true };
    return canjearRegistro({ userId, registro });
  },

  /**
   * Prepara una licencia para una compra pagada por la web.
   *
   * Devuelve los datos para crearla y la URL ya montada, pero no la guarda: de
   * eso se encarga la transacción del cobro, para que la licencia y el pago se
   * confirmen juntos o no se confirme ninguno.
   */
  async prepareForPurchase({ userId, productCode, pareja: compraPareja = false }) {
    // ¿Está renovando? Si ya tiene una licencia de este mismo grupo y no está
    // revocada, se le alarga esa en vez de emitirle otra. Emitir una nueva le
    // dejaría dos conectores en Claude —uno de ellos muerto— y le obligaría a
    // reinstalar cada trimestre, que es la forma más rápida de que no renueve.
    //
    // Una revocada no cuenta: pagar de nuevo no puede deshacer una revocación
    // por uso compartido. En ese caso se emite una limpia y la vieja se queda
    // como está, con su motivo.
    // Sin el conector de AcostaIA atado a una compra: renovar es de la comprada.
    const vigente = await prisma.license.findFirst({
      where: { userId, productCode, status: { not: 'REVOKED' }, acostaiaDeId: null, parejaDeId: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true, expiresAt: true, pareja: true },
    });

    // La duración ya NO llega por parámetro: la decide el plan, para que compra
    // y canje no puedan discrepar nunca. Tesis en pareja (10-dic-2026): con los
    // topes de pareja si compra la de pareja o si ya la tenía.
    const pareja = Boolean(compraPareja || vigente?.pareja);
    const { durationDays, topes } = await contratoDelProducto(productCode, { pareja });

    if (vigente) {
      // Se cuenta desde la caducidad actual si aún no ha llegado, y desde hoy
      // si ya pasó: renovar con margen no debe costarle los días que le
      // quedaban. Una licencia sin caducidad —de las vendidas «de por vida»—
      // se queda sin caducidad: pagar no puede empeorar lo que ya tenía.
      const sinCaducidad = vigente.expiresAt === null;
      const desde = vigente.expiresAt > new Date() ? vigente.expiresAt : new Date();

      return {
        renovacion: {
          licenseId: vigente.id,
          expiresAt: sinCaducidad || durationDays === 0 ? null : addDays(desde, durationDays),
          topes,
          pareja,
        },
      };
    }

    const token = generateOpaqueToken(32);

    return {
      data: {
        userId,
        productCode,
        tokenHash: hashToken(token),
        tokenHint: token.slice(0, 8),
        expiresAt: durationDays > 0 ? addDays(new Date(), durationDays) : null,
        ...topes,
        pareja,
      },
      connectorUrl: urlDelConector(token),
    };
  },

  /**
   * Valida el token que viene en la URL del conector. Es la puerta de entrada
   * del MCP, así que se comprueba todo aquí: existe, está activa, no ha caducado
   * y la cuenta del dueño sigue en pie.
   */
  async authenticate(token) {
    if (!token) {
      throw new AppError('Falta la licencia.', {
        statusCode: 401,
        code: ERROR_CODES.LICENSE_INVALID,
      });
    }

    const licencia = await licenseRepository.findByTokenHash(hashToken(token));

    if (!licencia) {
      throw new AppError(URL_QUE_YA_NO_VALE, {
        statusCode: 401,
        code: ERROR_CODES.LICENSE_INVALID,
      });
    }

    if (licencia.status !== 'ACTIVE') {
      throw new AppError('Esta licencia está desactivada. Escríbenos si crees que es un error.', {
        statusCode: 403,
        code: ERROR_CODES.LICENSE_REVOKED,
      });
    }

    if (licencia.expiresAt && licencia.expiresAt <= new Date()) {
      throw new AppError('Esta licencia caducó.', {
        statusCode: 403,
        code: ERROR_CODES.LICENSE_REVOKED,
      });
    }

    if (licencia.user.status !== 'ACTIVE') {
      throw new AppError('La cuenta asociada a esta licencia no está activa.', {
        statusCode: 403,
        code: ERROR_CODES.LICENSE_REVOKED,
      });
    }

    if (licencia.parejaDeId && licencia.companero?.status !== 'ACTIVE') {
      throw new AppError('La cuenta asociada a esta licencia no está activa.', {
        statusCode: 403,
        code: ERROR_CODES.LICENSE_REVOKED,
      });
    }

    // Conector de prueba con el enlace apagado o pasado de su hora de fin. Se
    // mira aquí, en cada llamada, y no revocando las licencias una a una: así
    // el administrador corta a los treinta de golpe, y si vuelve a encender el
    // enlace vuelven como estaban. La hora de fin cuenta desde que se creó el
    // enlace, y corta también los conectores entregados antes de que fuera así.
    const enlace = licencia.user.trialLink;
    if (enlace && (!enlace.active || enlaceTerminado(enlace))) {
      throw new AppError(
        'Esta prueba del conector terminó. Si quieres seguir, tienes los planes en acostaresearch.com/planes.',
        { statusCode: 403, code: ERROR_CODES.LICENSE_REVOKED },
      );
    }

    if (licencia.acostaiaDeId || licencia.parejaDeId) return conLaComprada(licencia);

    return licencia;
  },

  /**
   * Anota la llamada. Nunca lanza: si falla el registro de uso no se le puede
   * negar el servicio a un cliente que sí pagó.
   */
  async recordUsage({
    licenseId,
    tool,
    prompt,
    sessionId,
    ok = true,
    durationMs,
    kind = 'NORMAL',
    inputTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    costCents = 0,
    cuentaParaElTope = false,
    // La consulta ya se descontó con `reserveLimits`: solo falta su coste.
    cupoReservado = false,
  }) {
    try {
      await licenseRepository.recordUsage({
        licenseId,
        tool,
        // Solo el hash: sirve para comparar consultas entre sí sin conservar
        // lo que escribió el tesista, que es material de su tesis.
        promptHash: prompt ? hashToken(prompt) : null,
        sessionId: sessionId ?? null,
        ok,
        durationMs,
        kind,
        inputTokens,
        outputTokens,
        cachedTokens,
        costCents,
      });

      // Las consultas baratas (catálogo, estado) se registran pero no gastan
      // cupo: sería absurdo que alguien se quedara sin capítulos por haber
      // mirado la lista tres veces.
      if (cupoReservado || cuentaParaElTope) {
        const cupo = await claveDelCupo(licenseId);
        if (cupoReservado) await limites.anotarCoste(cupo, costCents);
        else await limites.registrar(cupo, { costCents });
      }
    } catch (error) {
      logger.error({ err: error, licenseId }, 'No se pudo registrar el uso de la licencia');
    }

    // La vigilancia va aparte y sin await: si tarda o falla, el tesista ya
    // tiene su respuesta. Ella misma se salta si revisó hace poco.
    watch.evaluar(licenseId).catch(() => undefined);
  },

  /** ¿Le queda cupo a esta licencia? Se consulta ANTES de gastar tokens. */
  checkLimits(licencia) {
    return limites.comprobar(licencia);
  },

  /**
   * Toma la consulta del cupo antes de trabajar, en una sola sentencia: dos
   * llamadas a la vez no pueden pasar las dos con la última consulta del día.
   */
  reserveLimits(licencia) {
    return limites.reservar(licencia);
  },

  /** Devuelve una consulta reservada cuyo trabajo falló. Nunca lanza. */
  async releaseLimits(reserva) {
    try {
      await limites.liberar(reserva);
    } catch (error) {
      logger.error({ err: error, licenseId: reserva?.licenseId }, 'No se pudo devolver la consulta');
    }
  },

  usageSummary(licencia) {
    return limites.resumen(licencia);
  },

  /** El cupo en palabras, con el periodo pegado al número. */
  describirCupo(uso) {
    return limites.describirCupo(uso);
  },

  listAlerts(licenseId) {
    return watch.listarAlertas(licenseId);
  },

  openAlerts(alcance) {
    return watch.alertasAbiertas({ pais: alcance?.filtro });
  },

  /**
   * Le asegura al administrador una licencia viva de cada producto, gratis y
   * para siempre.
   *
   * POR QUÉ NO SE RESUELVE CON UN CÓDIGO DE CORTESÍA
   * ------------------------------------------------
   * Se podía: generar dos códigos y canjearlos. Pero un canje deja rastro de
   * venta —un `ActivationCode` gastado y, si lleva importe, un `Payment`—, y
   * ninguna de las dos cosas ocurrió. El dueño no se compra su producto. Aquí
   * la licencia nace sin código y sin cobro: en Movimientos no aparece nada,
   * que es exactamente lo que pasó.
   *
   * SIN CADUCIDAD Y SIN TOPES
   * -------------------------
   * `expiresAt` nulo y los topes a cero —0 = sin tope en toda la casa—. Los
   * topes existen para contener el gasto y para frenar la descarga sistemática
   * del método por parte de un comprador; sobre el dueño no aplica ninguna de
   * las dos, y quedarse sin cupo el día que enseña su propio producto es el
   * único desenlace que este código tiene que evitar.
   *
   * El modo de entrega SÍ se copia del plan: es lo que hace que el conector del
   * administrador se comporte igual que el del comprador, que es justo para lo
   * que le sirve tenerlo.
   *
   * QUÉ PRODUCTOS
   * -------------
   * Los del catálogo, no una lista escrita aquí. Hoy son el método de tesis con
   * Humanizador y la ruta del artículo científico; el día que se añada un
   * tercero, el administrador lo tendrá sin que nadie toque este archivo.
   *
   * Es idempotente: se llama cada vez que el administrador abre su panel y no
   * hace nada si ya las tiene. Se mira la licencia en CUALQUIER estado, no solo
   * activa: si se revocó una a mano, volver a emitirla en la siguiente visita
   * desharía esa decisión en silencio.
   */
  async ensureForAdmin(userId, email = null) {
    // Dos pestañas abiertas a la vez piden el panel a la vez, y no hay índice
    // único que impida dos licencias del mismo producto. El cerrojo es de este
    // proceso, que es donde ocurre la carrera: son dos peticiones del mismo
    // administrador con milisegundos de diferencia, no dos servidores.
    const enCurso = emisionesDeAdmin.get(userId);
    if (enCurso) return enCurso;

    // El correo decide los productos en prueba (`Plan.soloPara`). Sin él, solo
    // los normales: nunca se le emite a nadie algo que no se sabe si puede ver.
    const tarea = emitirParaAdmin(userId, email).finally(() => emisionesDeAdmin.delete(userId));
    emisionesDeAdmin.set(userId, tarea);
    return tarea;
  },

  /**
   * Por dónde va el comprador en su puesta en marcha.
   *
   * NO ES UNA GUÍA, ES UN ESTADO. Cada paso se marca porque ocurrió de verdad,
   * no porque alguien pulsara «entendido». Esa es toda la diferencia: una lista
   * que hay que ir tachando a mano se queda desactualizada el primer día y deja
   * de mirarse; una que se marca sola le dice al comprador dónde está y nos dice
   * a nosotros dónde se atasca la gente.
   *
   * Y hace falta. De dieciséis licencias repartidas en una semana, TRES no
   * llegaron a llamar al conector ni una vez. Nadie lo supo hasta que se miró la
   * base a mano; el comprador tampoco tenía en pantalla nada que le dijera que
   * se había quedado a medias.
   *
   * El paso de «conectado» se da por hecho con CUALQUIER llamada, y es la señal
   * más fiable que hay: si este servidor oyó algo de esa licencia, la URL se
   * pegó bien en Claude. No hace falta preguntarle a nadie.
   */
  async progresoDeArranque(userId) {
    const [usuario, licencias] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { emailVerifiedAt: true, googleId: true },
      }),
      // Tesis en pareja (10-dic-2026): el acceso del compañero cuelga del
      // titular (`userId` es el del titular), así que se busca también por
      // `parejaUserId`. Y al titular no se le cuenta el del compañero: su
      // «conectaste el conector» tiene que ser suyo.
      prisma.license.findMany({
        where: { OR: [{ userId, parejaDeId: null }, { parejaUserId: userId }] },
        select: { id: true, status: true, expiresAt: true, callsTotal: true },
      }),
    ]);

    const vigente = (l) =>
      l.status === 'ACTIVE' && (l.expiresAt === null || new Date(l.expiresAt) > new Date());

    const tieneAcceso = licencias.some(vigente);
    const conectado = licencias.some((l) => l.callsTotal > 0);

    // Las herramientas usadas, solo si ya llamó alguna vez. Sin esto sería una
    // consulta más por cada visita al panel para responder siempre que no.
    let capitulo = false;
    let fuentes = false;

    if (conectado) {
      const usos = await prisma.licenseUsage.groupBy({
        by: ['tool'],
        where: { licenseId: { in: licencias.map((l) => l.id) } },
      });

      // `entregar:` y `redactar` son las dos formas en que se ha servido un
      // capítulo; las dos cuentan como haber trabajado uno de verdad, a
      // diferencia de `listar_capitulos`, que es solo asomarse al índice.
      capitulo = usos.some((u) => /^(entregar|redactar)[:$]?/.test(u.tool));
      fuentes = usos.some((u) => u.tool === 'buscar_fuentes');
    }

    return {
      // Quien entró con Google llega verificado por Google: pedirle que
      // confirme un correo que ya confirmó Google sería un paso inventado.
      cuenta: Boolean(usuario?.emailVerifiedAt || usuario?.googleId),
      acceso: tieneAcceso,
      conectado,
      capitulo,
      fuentes,
    };
  },

  /**
   * Licencias del comprador con su consumo ya normalizado.
   *
   * El contador guardado puede ser de ayer; aquí se traduce a lo que de verdad
   * lleva consumido hoy, para que el panel no muestre un número caducado.
   */
  async listForUser(userId) {
    // Tesis en pareja (10-dic-2026): si alguien lo invitó antes de que tuviera
    // cuenta, su acceso se crea ahora. Un fallo aquí no le deja sin su panel.
    await pareja.reclamarPendientes(userId).catch((error) => {
      logger.error({ err: error, userId }, 'No se pudieron crear los accesos de tesis en pareja pendientes');
    });
    const licencias = await licenseRepository.listForUser(userId);
    // Y las tesis en pareja de otro en las que es el compañero.
    const comoCompanero = await pareja.accesosComoCompanero(userId);
    const dia = limites.selloDia();
    const mes = limites.selloMes();

    // Cómo se llama cada producto, y si todavía se vende.
    //
    // La licencia guarda el código —METODO_9_SKILLS— porque es lo que no cambia
    // aunque el plan se renombre. Pero eso no es lo que se le enseña a nadie: el
    // dueño ve «METODO_DE_TESIS_HUMANIZADOR» donde debería leer el nombre que él
    // mismo le puso al producto.
    const planes = await prisma.plan.findMany({
      where: {
        kind: 'LICENSE',
        productCode: { in: [...licencias, ...comoCompanero].map((l) => l.productCode) },
        pareja: false,
      },
      select: { productCode: true, name: true, active: true },
    });

    const nombreDe = new Map();
    const seVende = new Set();
    for (const plan of planes) {
      // Gana el activo: un producto puede arrastrar planes viejos con nombres
      // antiguos, y el nombre bueno es el del que está a la venta.
      if (plan.active || !nombreDe.has(plan.productCode)) {
        nombreDe.set(plan.productCode, plan.name);
      }
      if (plan.active) seVende.add(plan.productCode);
    }

    const propias = await Promise.all(licencias.map(async ({ counter, ...licencia }) => ({
      ...licencia,
      /**
       * Tesis en pareja: su compañero (o a quién invitó) y si aún puede
       * cambiarlo. Nulo si la licencia no es de pareja.
       */
      parejaEstado: licencia.pareja ? await pareja.estadoDeLaPareja(licencia.id) : null,
      /** El nombre de venta. Si ningún plan lo nombra, el código: feo pero cierto. */
      productName: enPareja(nombreDe.get(licencia.productCode) ?? licencia.productCode, licencia.pareja),
      /**
       * El producto ya no se vende.
       *
       * No implica que la licencia no sirva: quien lo compró antes de retirarlo
       * conserva su acceso, y retirar un plan es dejar de venderlo, no quitarle
       * lo pagado a nadie.
       */
      retirado: !seVende.has(licencia.productCode),
      /**
       * Si este producto trae las herramientas del panel: Scopus, Zotero,
       * Mendeley, R y el cualitativo.
       *
       * Lo decide el servidor y no el navegador porque es la misma regla que
       * aplica el resto del backend —el mapeo bibliométrico, la subida de la
       * matriz, la de las entrevistas—, y dos sitios que deciden lo mismo
       * acaban decidiendo distinto. Ver `productos/producto.perfil`.
       */
      herramientas: traeHerramientas(licencia.productCode),
      usage: {
        callsToday: counter?.dayStamp === dia ? counter.callsToday : 0,
        callsMonth: counter?.monthStamp === mes ? counter.callsMonth : 0,
        costCentsMonth: counter?.monthStamp === mes ? counter.costCentsMonth : 0,
      },
    })));

    // Las de compañero: su propia URL, con el estado, la caducidad, los topes
    // y el cupo de la del titular.
    const ajenas = comoCompanero.map(({ parejaDe, user, ...licencia }) => {
      const contador = parejaDe?.counter;
      return {
        ...licencia,
        status: licencia.status === 'ACTIVE' ? (parejaDe?.status ?? 'REVOKED') : licencia.status,
        expiresAt: parejaDe?.expiresAt ?? null,
        callsPerDay: parejaDe?.callsPerDay ?? 0,
        callsPerMonth: parejaDe?.callsPerMonth ?? 0,
        costCentsPerMonth: parejaDe?.costCentsPerMonth ?? 0,
        callsLimitTotal: parejaDe?.callsLimitTotal ?? 0,
        costCentsLimitTotal: parejaDe?.costCentsLimitTotal ?? 0,
        variasTesis: false,
        pareja: false,
        parejaEstado: null,
        /** Es compañero de esta tesis: la compró `titular`. */
        comoCompanero: true,
        titular: {
          email: user?.email ?? null,
          nombre: [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() || user?.email || '',
        },
        productName: enPareja(nombreDe.get(licencia.productCode) ?? licencia.productCode, true),
        retirado: !seVende.has(licencia.productCode),
        herramientas: traeHerramientas(licencia.productCode),
        usage: {
          callsToday: contador?.dayStamp === dia ? contador.callsToday : 0,
          callsMonth: contador?.monthStamp === mes ? contador.callsMonth : 0,
          costCentsMonth: contador?.monthStamp === mes ? contador.costCentsMonth : 0,
        },
      };
    });

    return [...propias, ...ajenas];
  },

  /** El titular añade o cambia a su compañero de la tesis en pareja. */
  anadirCompanero({ licenseId, userId, email, esAdmin = false }) {
    return pareja.anadirCompanero({ licenseId, userId, email, esAdmin });
  },

  /** Administrador: enciende o apaga la tesis en pareja de una licencia. */
  setPareja({ id, activar }) {
    return pareja.setPareja({ id, activar });
  },

  /**
   * Genera una URL nueva para una licencia y anula la anterior.
   *
   * Hace falta porque del token solo se guarda el hash: si el comprador pierde
   * la URL, no hay forma de volver a mostrársela. Rotar también es la salida
   * cuando sospecha que se la copiaron, sin tener que revocarle el acceso.
   */
  async rotate({ licenseId, userId }) {
    const licencia = await licenseRepository.findOwned(licenseId, userId);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    if (licencia.status !== 'ACTIVE') {
      throw new AppError('Esta licencia está desactivada; no se le puede generar una URL nueva.', {
        statusCode: 409,
        code: ERROR_CODES.LICENSE_REVOKED,
      });
    }

    const token = generateOpaqueToken(32);
    const actualizada = await licenseRepository.replaceToken(licenseId, {
      tokenHash: hashToken(token),
      tokenHint: token.slice(0, 8),
    });

    logger.info({ licenseId, userId }, 'URL del conector regenerada');
    return { license: actualizada, connectorUrl: urlDelConector(token) };
  },

  /**
   * Mueve una licencia a otro producto, desde el panel.
   *
   * Existe porque el catálogo cambia: quien compró «las 9 skills» antes de que
   * existiera la ruta del artículo tiene derecho a que se le amplíe sin volver a
   * pagar, y hasta ahora la única forma era emitirle una licencia nueva —con
   * otra URL— y revocarle la vieja. Eso le rompe el conector instalado por una
   * decisión que no tomó él.
   *
   * Aquí no cambia la URL. El token cuelga de la licencia y la licencia es la
   * misma; lo único que cambia es qué capítulos le devuelve el conector, y eso
   * es inmediato.
   */
  async changeProduct({ id, productCode, byId }) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    if (licencia.productCode === productCode) {
      throw new ConflictError('Esa licencia ya está en ese producto.');
    }

    // Sin plan activo no hay topes que copiar, y dejarla con los de antes sería
    // darle un catálogo que no puede usar. Mejor negarse aquí.
    const contrato = await contratoDelProducto(productCode);
    if (!contrato.planId) {
      throw new ValidationError(
        `No hay ningún plan activo para «${productCode}», así que no sé con qué topes dejarla.`,
      );
    }

    const actualizada = await licenseRepository.changeProduct(id, {
      productCode,
      delivery: contrato.delivery,
      topes: contrato.topes,
    });

    logger.info(
      { licenseId: id, de: licencia.productCode, a: productCode, porAdmin: byId },
      'Licencia movida de producto desde el panel',
    );

    avisarDelCambioDeProducto({
      userId: licencia.userId,
      planName: contrato.nombre,
      productCode,
    });

    return { license: actualizada, anterior: licencia.productCode };
  },

  /**
   * Permite (o deja de permitir) que abra varias tesis de este método.
   *
   * No toca la URL ni lo que ya tiene. Al quitarlo, las tesis que ya abrió se
   * conservan y puede seguir eligiendo entre ellas; lo único que pierde es el
   * botón de abrir otra.
   */
  async setVariasTesis({ id, activar, byId }) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    const actualizada = await licenseRepository.setVariasTesis(id, activar);
    logger.info(
      { licenseId: id, variasTesis: activar, porAdmin: byId },
      'Permiso de varias tesis cambiado desde el panel',
    );
    return actualizada;
  },

  /**
   * Cambia cuánto dura el acceso: `dias` desde el canje, o nulo para que no
   * caduque. Se cuenta desde el canje, igual que la duración que se pone al
   * vender el método, para que el número del panel signifique lo mismo en los
   * dos sitios.
   *
   * No toca el estado: una revocada sigue revocada aunque se le alargue el
   * plazo. Reactivar es otro botón, y a propósito.
   */
  async setDuracion({ id, dias, byId }) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    const expiresAt = dias === null ? null : addDays(new Date(licencia.createdAt), dias);
    const actualizada = await licenseRepository.setCaducidad(id, expiresAt);
    logger.info(
      { licenseId: id, dias, antes: licencia.expiresAt, ahora: expiresAt, porAdmin: byId },
      'Duración de la licencia cambiada desde el panel',
    );
    return actualizada;
  },

  /** De qué cuenta es la licencia. Para tocar la cuenta desde la ficha del acceso. */
  async duenoDe(id) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');
    return licencia.userId;
  },

  listAll(filtros, alcance) {
    return licenseRepository.listAll({ ...filtros, pais: alcance?.filtro });
  },

  /**
   * Corta el paso si la licencia no es de un cliente del país de quien pregunta.
   * Al dueño no le afecta. Ver `middlewares/panelDePais`.
   */
  async exigirAlcance(id, alcance) {
    if (!alcance?.dePais) return;
    const licencia = await prisma.license.findUnique({
      where: { id },
      select: { user: { select: { pais: true } } },
    });
    exigirPais(alcance, licencia?.user?.pais, 'No encontramos esa licencia.');
  },

  /** Lo mismo para un código de activación: el país es el de quien lo emitió. */
  async exigirAlcanceDelCodigo(id, alcance) {
    if (!alcance?.dePais) return;
    const codigo = await prisma.activationCode.findUnique({ where: { id }, select: { pais: true } });
    exigirPais(alcance, codigo?.pais, 'Ese código no existe.');
  },

  /** Ficha completa de una licencia: estado, uso reciente y diagnóstico. */
  async inspect(id) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    const desde = addDays(new Date(), -VENTANA_ANALISIS_DIAS);
    const usos = await licenseRepository.usagesSince(id, desde);
    const titular = await prisma.user.findUnique({
      where: { id: licencia.userId },
      select: { acostaiaId: true },
    });

    // Tesis en pareja: en la del titular, su compañero; en la del compañero, su cuenta.
    const companero = licencia.parejaUserId
      ? await prisma.user.findUnique({ where: { id: licencia.parejaUserId }, select: { email: true } })
      : null;

    return {
      license: {
        ...licencia,
        parejaEstado: licencia.pareja ? await pareja.estadoDeLaPareja(id) : null,
        companeroEmail: companero?.email ?? null,
      },
      diagnostico: analizar(usos, {
        variasTesis: licencia.variasTesis,
        deAcostaIA: Boolean(titular?.acostaiaId || licencia.acostaiaDeId),
      }),
      usosRecientes: await licenseRepository.recentUsages(id),
      historial: await historialDe(id),
    };
  },

  /**
   * Revisa todas las licencias activas y devuelve las que pintan mal.
   *
   * A propósito NO revoca nada por su cuenta. Una revocación automática por una
   * señal estadística puede dejar tirado a un cliente legítimo en plena semana
   * de sustentación; que la última palabra la tenga una persona sale más barato
   * que perder a un comprador que sí pagó.
   */
  async review({ limit = 200 } = {}) {
    const licencias = await licenseRepository.listAll({ status: 'ACTIVE', limit });
    const desde = addDays(new Date(), -VENTANA_ANALISIS_DIAS);
    const hallazgos = [];

    for (const licencia of licencias) {
      const usos = await licenseRepository.usagesSince(licencia.id, desde);
      const diagnostico = analizar(usos, {
        variasTesis: licencia.variasTesis,
        deAcostaIA: Boolean(licencia.user?.acostaiaId || licencia.acostaiaDeId),
      });

      if (diagnostico.nivel !== NIVELES.NORMAL) {
        hallazgos.push({ license: licencia, diagnostico });
      }
    }

    // Primero lo más grave.
    hallazgos.sort((a, b) => (a.diagnostico.nivel === NIVELES.SOSPECHA_ALTA ? -1 : 1));
    return hallazgos;
  },

  async revoke(id, reason, adminId = null) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    const actualizada = await licenseRepository.setStatus(id, {
      status: 'REVOKED',
      revokedReason: reason,
      adminId,
    });

    logger.warn({ licenseId: id, reason }, 'Licencia revocada');

    // Revocar otra vez una ya revocada solo corrige el motivo: no se le manda
    // un segundo correo por lo mismo.
    if (licencia.status !== 'REVOKED') {
      avisarDeLaRevocacion({ userId: licencia.userId, reason, licenseId: id });
    }

    return actualizada;
  },

  /**
   * Borra una licencia y todo su rastro de uso. No hay vuelta atrás.
   *
   * Existe para limpiar pruebas, no para gestionar clientes: a un comprador de
   * verdad se le REVOCA —queda la fila, el motivo y la fecha, y se puede
   * reactivar—. Borrar es para las licencias que uno se emitió a sí mismo
   * probando, que no deberían contar en ninguna cifra ni aparecer en ninguna
   * lista dentro de seis meses.
   *
   * El cobro asociado NO se borra: se suelta. Ver `licenseRepository.remove`.
   */
  async eliminar({ id, adminId }) {
    const licencia = await licenseRepository.findForRemoval(id);
    if (!licencia) throw new NotFoundError('Esa licencia no existe.');

    await licenseRepository.remove(id);

    // A nivel de aviso: es irreversible y toca el acceso de alguien, así que
    // tiene que poder reconstruirse qué se borró aunque la fila ya no esté.
    logger.warn(
      {
        licenseId: id,
        producto: licencia.productCode,
        estado: licencia.status,
        token: licencia.tokenHint,
        consultas: licencia.callsTotal,
        titular: licencia.user?.email,
        cobrosSoltados: licencia.payments.map((pago) => pago.id),
        borradaPor: adminId,
      },
      'Licencia borrada desde el panel',
    );

    return { id };
  },
  async reactivate(id, adminId = null) {
    const licencia = await licenseRepository.findById(id);
    if (!licencia) throw new NotFoundError('No encontramos esa licencia.');

    logger.info({ licenseId: id, adminId }, 'Licencia reactivada');
    return licenseRepository.setStatus(id, { status: 'ACTIVE', adminId });
  },

  listCodes(filtros, alcance) {
    return licenseRepository.listCodes({ ...filtros, pais: alcance?.filtro });
  },

  async voidCode(id) {
    const { count } = await licenseRepository.voidCode(id);
    if (count === 0) {
      throw new AppError('Ese código ya se canjeó o ya estaba anulado.', {
        statusCode: 409,
        code: ERROR_CODES.LICENSE_CODE_USED,
      });
    }
  },

  /**
   * Borra un código de la lista. Irreversible, y distinto de anularlo.
   *
   * Anular deja la fila con su venta apuntada y solo impide el canje; esto la
   * saca de la lista y de las cifras. Está para limpiar los que uno se generó
   * probando, que si no se quedan ahí para siempre.
   *
   * La licencia que ese código entregó NO se toca: la clave la guarda la
   * licencia y la base la deja en nulo al borrar el código, así que quien lo
   * canjeó sigue entrando igual. El pago del canje tampoco se va, y eso tiene
   * una consecuencia que conviene saber: ese dinero deja de contarse como
   * «código de activación» y pasa a contarse por su medio —Yape, Western Union—,
   * porque es el pago el que queda.
   */
  async deleteCode(id) {
    const codigo = await prisma.activationCode.findUnique({
      where: { id },
      select: { id: true, hint: true, status: true, amountCents: true, proofPath: true },
    });
    if (!codigo) throw new NotFoundError('Ese código no existe.');

    await prisma.activationCode.delete({ where: { id } });

    // El comprobante se va con él: sin la venta a la que pertenece, esa imagen
    // ya no justifica nada.
    if (codigo.proofPath) await proofStorage.borrar(codigo.proofPath);

    logger.warn(
      { hint: codigo.hint, status: codigo.status, amountCents: codigo.amountCents },
      'Código de activación borrado desde el panel',
    );

    return { hint: codigo.hint };
  },
};

module.exports = licenseService;

// Se expone aparte de la API del servicio, y a propósito: es una función pura y
// es la que decide si una venta se apunta o se pierde, así que conviene poder
// probarla sin una base de datos delante.
module.exports.pagoDelCodigo = pagoDelCodigo;

// Los enlaces de prueba emiten licencias por su cuenta, sin código ni cobro, y
// tienen que montar la URL y leer el plan exactamente igual que aquí.
module.exports.urlDelConector = urlDelConector;
module.exports.contratoDelProducto = contratoDelProducto;
module.exports.URL_QUE_YA_NO_VALE = URL_QUE_YA_NO_VALE;
