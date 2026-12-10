'use strict';

const crypto = require('node:crypto');
const prisma = require('../../lib/prisma');
const env = require('../../config/env');
const logger = require('../../config/logger');
const { ERROR_CODES } = require('../../config/constants');
const { sendMail } = require('../../lib/mailer');
const plantillas = require('../../lib/emailTemplates');
const { avisarAlAdmin, avisarAlProgramador } = require('../../lib/notify');
const billingRepository = require('../billing/billing.repository');
const { enPrueba } = require('../billing/plan.visibilidad');
const discountService = require('../billing/discount.service');
const paymentRepository = require('./payment.repository');
const proofStorage = require('./proof.storage');
const { revisarCaptura } = require('./proof.revision');
const { entregarPago } = require('./payment.delivery');
const carrito = require('./payment.carrito');
const { comprobarRenovacion } = require('./payment.renovacion');
const { AppError, NotFoundError } = require('../../shared/errors/AppError');
const billeteraService = require('./billetera.service');
const medioService = require('./medio.service');
const { esCorreoDesechable } = require('../../shared/utils/correo-desechable');

/**
 * Pago manual por Yape o por Western Union.
 *
 * El comprador paga con el QR (o envía el giro), sube la captura y espera; un administrador la
 * mira y aprueba o rechaza. Solo al aprobar se crea la licencia, y con ella la
 * URL del conector.
 *
 * POR QUÉ HAY UNA PERSONA EN MEDIO
 * ---------------------------------
 * Una captura de pantalla no prueba nada: se falsifica en dos minutos y no hay
 * ninguna API de Yape con la que comprobarla. La revisión a mano no es una
 * carencia del sistema, es el único control que existe. Por eso el aviso al
 * administrador lleva el número de operación: lo que se coteja es el extracto
 * real, no la imagen.
 *
 * LA URL SÍ VIAJA POR CORREO, PERO NO SALE DE AQUÍ
 * -------------------------------------------------
 * Al aprobar se crea la licencia y su URL se le manda al comprador por correo.
 * Antes no: se le mandaba al panel a generarla él. Se cambió porque quien paga
 * por Yape no está mirando la pantalla cuando aprobamos —han pasado horas—, y
 * el correo es la única superficie que le alcanza en ese momento.
 *
 * El envío NO se hace en este archivo, sino en `payment.delivery`, que es el
 * mismo punto por el que pasa un cobro de pasarela: lo que recibe el comprador
 * no puede depender de por dónde pagó.
 *
 * Al administrador se le sigue sin enseñar esa URL: quien mira esta pantalla no
 * es el dueño de la licencia.
 */

/**
 * Los dos cobros manuales. Se revisan igual —captura, persona, entrega—; lo que
 * cambia es la moneda y, con ella, el precio.
 *
 * Yape cobra en soles, que es la moneda en la que se anuncian los precios.
 * Western Union lo usa quien paga desde fuera del Perú, y a ese comprador se le
 * cobra el precio en dólares de PayPal: dos precios distintos en dólares por la
 * misma compra no tendrían explicación.
 */
const MEDIOS = Object.freeze({
  YAPE: {
    proveedor: 'YAPE',
    nombre: 'Yape',
    moneda: 'PEN',
    prefijo: 'YP',
    precio: (plan) => plan.priceCents,
    rebaja: (descuento) => descuento.amountCents,
  },
  WESTERN_UNION: {
    proveedor: 'WESTERN_UNION',
    nombre: 'Western Union',
    moneda: 'USD',
    prefijo: 'WU',
    precio: (plan) => plan.priceUsdCents,
    rebaja: (descuento) => descuento.discountUsdCents,
  },
});

// Los de la casa y el de las billeteras de país, que pasan por la misma bandeja.
const PROVEEDORES = [
  ...Object.values(MEDIOS).map((medio) => medio.proveedor),
  billeteraService.PROVEEDOR,
];

/** El medio pedido, o un 409 si no se ofrece (Western Union sin beneficiario). */
function medioDe(metodo = 'YAPE') {
  const medio = MEDIOS[metodo] ?? MEDIOS.YAPE;

  if (medio.proveedor === 'WESTERN_UNION' && !env.westernUnion.activo) {
    throw new AppError('Por ahora no recibimos pagos por Western Union.', {
      statusCode: 409,
      code: ERROR_CODES.PAYMENT_FAILED,
    });
  }
  return medio;
}

/** El medio de un pago ya guardado, para los textos de la revisión. */
function medioDelPago(payment) {
  if (payment.provider === billeteraService.PROVEEDOR) {
    return { nombre: payment.billetera?.nombre ?? 'billetera digital' };
  }
  return MEDIOS[payment.provider] ?? MEDIOS.YAPE;
}

/** El medio de este pago: una billetera de país si se eligió una; si no, el de la casa. */
function resolverMedio(metodo, billeteraId) {
  return billeteraId ? billeteraService.medioDe(billeteraId) : medioDe(metodo);
}

/**
 * Avisa por correo de un comprobante de una billetera de país a quien lo va a
 * revisar: los administradores de ese país. A la casa no le llega —no es su
 * billetera—; el aviso al móvil va solo al programador, que lo recibe todo.
 */
async function avisarDeLaBilletera({ medio, comprador, planName, amountCents, operationCode, paymentId }) {
  const mensaje = plantillas.manualPaymentReceived({
    buyer: comprador,
    planName,
    amountCents,
    currency: medio.moneda,
    metodo: medio.nombre,
    operationCode: operationCode || null,
    paymentId,
  });
  for (const correo of await billeteraService.correosDelPais(medio.pais)) {
    avisar(correo, mensaje, { paymentId, pais: medio.pais });
  }
}

/** Importe para un aviso corto: «S/ 69.00» o «US$ 25.00». */
function importe(cents, moneda) {
  return `${moneda === 'USD' ? 'US$' : 'S/'} ${(cents / 100).toFixed(2)}`;
}

/** Sin O/0 ni I/1: la referencia se dicta por WhatsApp cuando algo se tuerce. */
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generarReferencia(prefijo) {
  let cuerpo = '';
  for (let i = 0; i < 8; i += 1) cuerpo += ALFABETO[crypto.randomInt(0, ALFABETO.length)];
  return `${prefijo}-${cuerpo}`;
}

/**
 * Lee la captura ANTES de abrir el pago y la rechaza si no parece un
 * comprobante (8-oct: lo pidió el dueño tras recibir la foto de un auto).
 *
 * Solo frena `NO_PARECE`, que es no encontrar ninguna huella. `DUDOSO` pasa,
 * y `SIN_LEER` (OCR caído o cola llena) también: un fallo nuestro no puede
 * dejar sin pagar a nadie. El veredicto se devuelve para guardarlo en el pago.
 */
async function exigirComprobante(buffer, { amountCents, metodo, operationCode }) {
  proofStorage.comprobarImagen(buffer);
  const rechazar = (mensaje) => {
    throw new AppError(mensaje, { statusCode: 422, code: ERROR_CODES.VALIDATION_ERROR });
  };
  const frenarPorFecha = (revision) => {
    if (revision.fechaFutura === true) {
      rechazar(
        `La fecha de la captura (${fechaLegible(revision.fechaLeida)}) es posterior a hoy. Ese comprobante no es válido: sube la pantalla real de tu pago.`,
      );
    }
    if (revision.fechaReciente === false) {
      rechazar(
        'La fecha de la captura no es de hoy ni de ayer. Sube el comprobante del pago que acabas de hacer; si pagaste antes, escríbenos por WhatsApp.',
      );
    }
  };

  // La lectura automática está hecha para las pantallas de Yape y de Western
  // Union. La de una billetera de país (Deuna, Nequi…) no trae nuestras
  // palabras, así que de ella solo se mira la FECHA: el 2-nov se aprobó una de
  // Deuna fechada dos días después del envío. Lo demás lo mira quien la aprueba.
  if (metodo === billeteraService.PROVEEDOR) {
    const leida = await revisarCaptura(buffer, { amountCents });
    if (leida.veredicto !== 'SIN_LEER') frenarPorFecha(leida);
    return { veredicto: 'SIN_LEER', fechaLeida: leida.fechaLeida ?? null };
  }

  const titular = await titularEsperado(metodo);
  const revision = await revisarCaptura(buffer, { amountCents, metodo, operationCode, titular });
  if (revision.veredicto === 'NO_PARECE') {
    rechazar(
      'Esa imagen no parece un comprobante de pago. Sube la pantalla que te muestra Yape (o tu recibo de Western Union) con el monto, la fecha y el número de operación.',
    );
  }
  // Lo de abajo solo frena cuando el OCR leyó algo: SIN_LEER no trae estos
  // campos, y un fallo nuestro no puede dejar a nadie sin pagar (24-oct).
  if (revision.operacionCoincide === false) {
    rechazar(
      'El número de operación que escribiste no aparece en la captura. Escribe el que sale en esta misma pantalla.',
    );
  }
  frenarPorFecha(revision);
  if (revision.destinatarioVisto === false) {
    rechazar(
      'En la captura no aparece a quién pagaste. Sube la pantalla completa del comprobante, donde se ve el nombre del destinatario.',
    );
  }
  return revision;
}

/** «2026-11-04» → «04/11/2026», como la ve el comprador en su captura. */
function fechaLegible(fecha) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fecha ?? '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : 'la que se lee';
}

/**
 * A nombre de quién tiene que salir el pago. El de Yape puede no estar
 * configurado (en producción solo hay QR): entonces vale el beneficiario de
 * Western Union, que es la misma persona. Si no se puede saber, null y no se
 * comprueba.
 */
async function titularEsperado(metodo) {
  try {
    const { yape, westernUnion } = await medioService.paraElCheckout({
      yape: manualService.datosDePago(),
      westernUnion: manualService.datosWesternUnion(),
    });
    if (metodo === 'WESTERN_UNION') return westernUnion?.beneficiario || null;
    return yape?.titular || westernUnion?.beneficiario || env.westernUnion.beneficiario || null;
  } catch (error) {
    logger.warn({ err: error }, 'No se pudo saber el titular para revisar la captura');
    return null;
  }
}

/** «77777777», «000000», «123456» o «987654»: un número de relleno, no una operación. */
function operacionDeRelleno(codigo) {
  const texto = String(codigo || '');
  if (texto.length < 2) return false;
  if (/^(.)\1+$/.test(texto)) return true;
  if (!/^\d+$/.test(texto)) return false;
  const cifras = [...texto].map(Number);
  const paso = cifras[1] - cifras[0];
  if (Math.abs(paso) !== 1) return false;
  return cifras.every((cifra, i) => i === 0 || cifra - cifras[i - 1] === paso);
}

const DIA_MS = 24 * 60 * 60 * 1000;
/** Rechazos en 24 h a partir de los cuales no se aceptan más envíos ese día. */
const TOPE_DE_RECHAZOS = 2;

/**
 * Lo que se mira antes de leer la captura (24-oct, tras dos capturas falsas
 * de un correo temporal): correo desechable, demasiados rechazos seguidos, y
 * un número de operación de relleno o que ya usó otro pago. Va antes del OCR
 * para no gastar lecturas en lo que no va a entrar.
 */
async function exigirEnvioCreible(userId, { proveedor, operationCode }) {
  const usuario = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (esCorreoDesechable(usuario?.email)) {
    throw new AppError(
      'No aceptamos pagos desde correos temporales. Entra con tu correo personal (Gmail, Outlook…) o escríbenos por WhatsApp.',
      { statusCode: 403, code: ERROR_CODES.PAYMENT_FAILED },
    );
  }

  const rechazos = await paymentRepository.countRecentRejections({
    userId,
    providers: PROVEEDORES,
    desde: new Date(Date.now() - DIA_MS),
  });
  if (rechazos >= TOPE_DE_RECHAZOS) {
    throw new AppError(
      'Rechazamos tus últimos comprobantes y no podrás enviar otro hasta mañana. Si tu pago es real, escríbenos por WhatsApp con la captura.',
      { statusCode: 429, code: ERROR_CODES.PAYMENT_FAILED },
    );
  }

  if (!operationCode) return;
  if (operacionDeRelleno(operationCode)) {
    throw new AppError(
      'Ese número de operación no es válido. Escribe el que sale en tu comprobante.',
      { statusCode: 422, code: ERROR_CODES.VALIDATION_ERROR },
    );
  }
  if (await paymentRepository.operationCodeInUse({ provider: proveedor, operationCode })) {
    throw new AppError(
      'Ese número de operación ya se usó en otro pago. Revisa que sea el de este comprobante.',
      { statusCode: 409, code: ERROR_CODES.PAYMENT_FAILED },
    );
  }
}

/**
 * Un comprobante en revisión por producto (24-oct: lo pidió el dueño tras ver
 * dos capturas del mismo comprador por el mismo plan). Para mandar otro, el
 * comprador cancela el que tiene en «Mis compras».
 */
async function exigirSinPendiente(userId, planes) {
  const pendientes = await paymentRepository.findInReviewForPlans(
    userId,
    planes.map((plan) => plan.id),
  );
  if (pendientes.length === 0) return;

  const nombres = [...new Set(pendientes.map((p) => `«${p.plan.name}»`))].join(', ');
  throw new AppError(
    `Ya enviaste un comprobante de ${nombres} y lo estamos revisando. Espera a que te avisemos o, si te equivocaste, cancélalo en tu perfil → Mis compras y envía otro.`,
    { statusCode: 409, code: ERROR_CODES.PAYMENT_FAILED },
  );
}

/** Apunta el veredicto en las filas. Si falla, la bandeja no lo enseña y ya. */
function apuntarRevision(ids, revision) {
  // Solo lo que enseña la bandeja: la columna corta a 255 caracteres.
  const { veredicto, operacionLeida, montoVisto, operacionCoincide, fechaLeida } = revision;
  const guardar = { veredicto, operacionLeida, montoVisto, operacionCoincide, fechaLeida: fechaLeida ?? null };
  paymentRepository.saveProofCheck(ids, guardar).catch((error) => {
    logger.warn({ err: error, ids }, 'No se pudo apuntar la revisión automática de la captura');
  });
}

/** El veredicto guardado, de vuelta a objeto. Null si no hay o no se entiende. */
function leerRevision(texto) {
  if (!texto) return null;
  try {
    return JSON.parse(texto);
  } catch {
    return null;
  }
}

/** El comprador, con lo justo para escribirle y para que el admin lo reconozca. */
const COMPRADOR = { id: true, email: true, firstName: true, lastName: true };

/**
 * Avisa sin bloquear.
 *
 * Un fallo del correo no puede tumbar la operación: el comprobante ya está
 * guardado y el pago ya está aprobado. Se registra y se sigue.
 */
function avisar(destinatario, mensaje, contexto) {
  if (!destinatario) return;

  sendMail({ to: destinatario, ...mensaje }).catch((error) => {
    logger.error({ err: error, ...contexto }, 'No se pudo enviar el aviso del pago manual');
  });
}

/**
 * A quién avisar de que hay un comprobante esperando.
 *
 * Si no está configurado en el .env se busca un administrador activo: es
 * preferible mirar en la base de datos a que el aviso se pierda porque nadie
 * rellenó una variable.
 */
async function correoDelAdministrador() {
  if (env.ADMIN_NOTIFY_EMAIL) return env.ADMIN_NOTIFY_EMAIL;

  const admin = await prisma.user.findFirst({
    where: { role: 'ADMIN', status: 'ACTIVE' },
    select: { email: true },
    orderBy: { createdAt: 'asc' },
  });

  if (!admin) {
    logger.warn('No hay ningún administrador al que avisar de los comprobantes de Yape');
    return null;
  }

  return admin.email;
}

/**
 * Qué se entregó, para que el administrador lo vea en el panel.
 *
 * Tres formas porque hay tres productos, y cada uno se comprueba mirando una
 * cosa distinta: la licencia por su producto, la bolsa por sus palabras y la
 * membresía por sus documentos al mes.
 */
function loEntregado(plan, entrega) {
  if (plan.kind === 'LICENSE') {
    return {
      tipo: 'LICENSE',
      licenseId: entrega.license.id,
      productCode: entrega.license.productCode,
    };
  }
  if (plan.kind === 'DOCUMENTO') {
    return {
      tipo: 'DOCUMENTO',
      docPackId: entrega.membresia.id,
      docsPorMes: entrega.membresia.docsPorMes,
      expiresAt: entrega.membresia.expiresAt,
      renovada: Boolean(entrega.renovada),
    };
  }
  // Epicuro y Huella (10-dic-2026): sin esto, aprobar su Yape caía en la bolsa
  // de palabras y rompía al leer `entrega.pack`, con el plan ya entregado.
  if (plan.kind === 'EPICURO') {
    return { tipo: 'EPICURO', expiresAt: entrega.epicuro?.expiresAt ?? null };
  }
  if (plan.kind === 'HUELLA') {
    return {
      tipo: 'HUELLA',
      topeDiario: entrega.huella?.topeDiario ?? null,
      expiresAt: entrega.huella?.expiresAt ?? null,
      renovada: Boolean(entrega.huella?.renovada),
    };
  }
  return { tipo: 'WORDS', packId: entrega.pack.id, words: entrega.pack.wordsTotal };
}

/** Los datos del cobro manual que quedan en el pago al aprobarlo. */
function capturaManual(payment, adminId) {
  return {
    // El número de operación es lo que permite cuadrarlo con el extracto;
    // si el comprador no lo puso, queda nuestra referencia.
    captureId: payment.operationCode || payment.providerOrderId,
    payerEmail: payment.user.email,
    raw: { metodo: payment.provider, aprobadoPor: adminId, aprobadoEn: new Date().toISOString() },
  };
}

/**
 * Aprueba todas las filas de un carrito, una detrás de otra y por el mismo
 * `entregarPago` que una compra suelta: si trae dos licencias, la segunda ve
 * ya creada la primera. La que otro administrador aprobó un instante antes
 * simplemente no entrega nada.
 */
async function aprobarCarrito({ cartId, adminId }) {
  const filas = (await paymentRepository.findCart(cartId)).filter(
    (fila) => fila.status === 'IN_REVIEW',
  );
  const entregados = [];

  for (const fila of filas) {
    const entrega = await entregarPago({
      payment: fila,
      estadoEsperado: 'IN_REVIEW',
      captura: capturaManual(fila, adminId),
      notaBolsa: `Pago por ${medioDelPago(fila).nombre} confirmado a mano (carrito)`,
    });
    if (!entrega) continue;

    await paymentRepository.markReviewed(fila.id, adminId);
    entregados.push(loEntregado(fila.plan, entrega));
  }

  logger.info(
    { cartId, adminId, productos: entregados.length },
    'Yape de un carrito aprobado y productos entregados',
  );

  return {
    alreadyProcessed: entregados.length === 0,
    payment: { id: filas[0]?.id ?? null, status: 'PAID' },
    entregado: entregados[0] ?? null,
    entregados,
  };
}

const manualService = {
  /** Datos del cobro que la web enseña junto al QR. */
  datosDePago() {
    return { titular: env.yape.titular, numero: env.yape.numero, currency: MEDIOS.YAPE.moneda };
  },

  /** A quién mandar el Western Union. `null` = no se ofrece. */
  datosWesternUnion() {
    const wu = env.westernUnion;
    if (!wu.activo) return null;
    return {
      beneficiario: wu.beneficiario,
      dni: wu.dni,
      ciudad: wu.ciudad,
      currency: MEDIOS.WESTERN_UNION.moneda,
    };
  },

  /**
   * Registra el pago y guarda el comprobante, en una sola operación.
   *
   * Van juntos a propósito: si fueran dos pasos, cada intento fallido de subir
   * la imagen dejaría una fila de pago huérfana que nadie va a mirar nunca.
   *
   * El importe lo calcula el servidor a partir del plan, igual que en PayPal.
   * Lo que diga el comprador que pagó es un dato del comprobante, no el precio.
   */
  async registrar({ userId, planCode, discountCode, operationCode, buffer, metodo, billeteraId }) {
    const medio = await resolverMedio(metodo, billeteraId);
    const plan = await billingRepository.findPlanByCode(planCode);
    // Igual que en la pasarela: uno en prueba no se vende aunque esté activo.
    if (!plan || !plan.active || enPrueba(plan)) {
      throw new NotFoundError(`No existe un plan activo con el código ${planCode}.`);
    }

    await comprobarRenovacion(userId, plan);
    await exigirSinPendiente(userId, [plan]);
    await exigirEnvioCreible(userId, { proveedor: medio.proveedor, operationCode });

    const precio = medio.precio(plan);
    if (!precio || precio <= 0) {
      throw new AppError(`El plan ${plan.name} no se vende por ${medio.nombre}.`, {
        statusCode: 409,
        code: ERROR_CODES.PLAN_NOT_PURCHASABLE,
      });
    }

    const descuento = await discountService.resolve({ code: discountCode, plan });
    const rebaja = descuento ? medio.rebaja(descuento) : 0;
    const amountCents = precio - rebaja;

    const revision = await exigirComprobante(buffer, {
      amountCents,
      metodo: medio.proveedor,
      operationCode,
    });

    const payment = await paymentRepository.create({
      userId,
      planId: plan.id,
      provider: medio.proveedor,
      providerOrderId: generarReferencia(medio.prefijo),
      amountCents,
      currency: medio.moneda,
      discountCodeId: descuento ? descuento.id : null,
      discountCents: rebaja,
      operationCode: operationCode || null,
      billeteraId: medio.billeteraId ?? null,
    });

    let comprobante;
    try {
      comprobante = await proofStorage.guardar(buffer, { paymentId: payment.id });
    } catch (error) {
      // Sin captura no hay nada que revisar: la fila se cierra en vez de
      // quedarse pendiente para siempre.
      await paymentRepository.fail(payment.id, { errorCode: 'PROOF_REJECTED' });
      throw error;
    }

    const enganchado = await paymentRepository.attachProof(payment.id, {
      userId,
      proofPath: comprobante.path,
      proofMime: comprobante.mime,
    });

    if (!enganchado) {
      await proofStorage.borrar(comprobante.path);
      throw new AppError('No pudimos registrar tu comprobante. Vuelve a intentarlo.', {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    const comprador = await prisma.user.findUnique({ where: { id: userId }, select: COMPRADOR });

    logger.info(
      { userId, paymentId: payment.id, plan: plan.code, amountCents, metodo: medio.proveedor },
      'Comprobante manual recibido, pendiente de revisión',
    );

    // El de una billetera de país no le llega a la casa: va a los
    // administradores de ese país. Ver `avisarDeLaBilletera`.
    if (medio.billeteraId) {
      await avisarDeLaBilletera({ medio, comprador, planName: plan.name, amountCents, operationCode, paymentId: payment.id });
    }
    avisar(
      medio.billeteraId ? null : await correoDelAdministrador(),
      plantillas.manualPaymentReceived({
        buyer: comprador,
        planName: plan.name,
        amountCents,
        currency: medio.moneda,
        metodo: medio.nombre,
        operationCode: operationCode || null,
        paymentId: payment.id,
      }),
      { paymentId: payment.id },
    );

    // Y un empujón al móvil, porque el correo se lee cuando uno abre el correo
    // y esto espera a que alguien lo mire. Va sin el correo del comprador a
    // propósito: ver quién es y su comprobante exige entrar al panel.
    (medio.billeteraId ? avisarAlProgramador : avisarAlAdmin)({
      titulo: `${medio.nombre} por revisar · ${importe(amountCents, medio.moneda)}`,
      mensaje: `${comprador.firstName} ${(comprador.lastName || '').charAt(0)}. · ${plan.name}`,
      etiquetas: ['moneybag'],
      enlace: `${env.APP_URL}/admin?seccion=yape`,
    });

    apuntarRevision([payment.id], revision);

    return {
      paymentId: payment.id,
      reference: payment.providerOrderId,
      amountCents,
      currency: medio.moneda,
      status: 'IN_REVIEW',
      plan: { code: plan.code, name: plan.name },
    };
  },

  /**
   * Un Yape por todo el carrito: una captura, un importe y una sola revisión.
   *
   * Cada producto queda en su propia fila con su referencia, y todas apuntan a
   * la misma captura. El administrador ve UN comprobante por la suma, y al
   * aprobarlo se entregan todos.
   */
  async registrarCarrito({ userId, items, discountCode, operationCode, buffer, metodo, billeteraId }) {
    const medio = await resolverMedio(metodo, billeteraId);
    const { lineas, delTotal } = await carrito.resolverLineas(items, {
      userId,
      precio: medio.precio,
      rebaja: medio.rebaja,
      medio: medio.nombre,
      discountCode,
    });
    await exigirSinPendiente(
      userId,
      lineas.map((linea) => linea.plan),
    );
    await exigirEnvioCreible(userId, { proveedor: medio.proveedor, operationCode });
    const amountCents = lineas.reduce((suma, linea) => suma + linea.amountCents, 0);
    const nombre = carrito.nombreDelCarrito(lineas.map((linea) => linea.plan));
    const cartId = crypto.randomUUID();

    const revision = await exigirComprobante(buffer, {
      amountCents,
      metodo: medio.proveedor,
      operationCode,
    });

    const filas = await paymentRepository.createCart(
      lineas.map((linea) => ({
        userId,
        planId: linea.plan.id,
        provider: medio.proveedor,
        providerOrderId: generarReferencia(medio.prefijo),
        amountCents: linea.amountCents,
        currency: medio.moneda,
        discountCodeId: carrito.codigoDeLaFila(linea, delTotal),
        discountCents: linea.rebaja,
        operationCode: operationCode || null,
        billeteraId: medio.billeteraId ?? null,
        cartId,
      })),
    );
    const lider = filas[0];
    const cerrarTodas = (errorCode) =>
      Promise.all(filas.map((fila) => paymentRepository.fail(fila.id, { errorCode })));

    let comprobante;
    try {
      comprobante = await proofStorage.guardar(buffer, { paymentId: lider.id });
    } catch (error) {
      await cerrarTodas('PROOF_REJECTED');
      throw error;
    }

    const enganchados = await Promise.all(
      filas.map((fila) =>
        paymentRepository.attachProof(fila.id, {
          userId,
          proofPath: comprobante.path,
          proofMime: comprobante.mime,
        }),
      ),
    );

    if (enganchados.some((ok) => !ok)) {
      await cerrarTodas('PROOF_REJECTED');
      await proofStorage.borrar(comprobante.path);
      throw new AppError('No pudimos registrar tu comprobante. Vuelve a intentarlo.', {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    const comprador = await prisma.user.findUnique({ where: { id: userId }, select: COMPRADOR });

    logger.info(
      { userId, cartId, productos: filas.length, amountCents, metodo: medio.proveedor },
      'Comprobante manual de un carrito recibido, pendiente de revisión',
    );

    // Un solo aviso por la suma: es un solo comprobante que mirar.
    if (medio.billeteraId) {
      await avisarDeLaBilletera({ medio, comprador, planName: nombre, amountCents, operationCode, paymentId: lider.id });
    }
    avisar(
      medio.billeteraId ? null : await correoDelAdministrador(),
      plantillas.manualPaymentReceived({
        buyer: comprador,
        planName: nombre,
        amountCents,
        currency: medio.moneda,
        metodo: medio.nombre,
        operationCode: operationCode || null,
        paymentId: lider.id,
      }),
      { paymentId: lider.id, cartId },
    );
    (medio.billeteraId ? avisarAlProgramador : avisarAlAdmin)({
      titulo: `${medio.nombre} por revisar · ${importe(amountCents, medio.moneda)}`,
      mensaje: `${comprador.firstName} ${(comprador.lastName || '').charAt(0)}. · ${nombre}`,
      etiquetas: ['moneybag'],
      enlace: `${env.APP_URL}/admin?seccion=yape`,
    });

    apuntarRevision(
      filas.map((fila) => fila.id),
      revision,
    );

    return {
      paymentId: lider.id,
      reference: lider.providerOrderId,
      amountCents,
      currency: medio.moneda,
      status: 'IN_REVIEW',
      plan: { code: 'CARRITO', name: nombre },
      discount: carrito.resumenDelTotal(delTotal),
      items: carrito.resumenDeLineas(lineas),
    };
  },

  /**
   * Comprobantes esperando revisión. Es la bandeja del administrador.
   *
   * Un carrito sale UNA vez, con la suma y la lista de lo que lleva: es una
   * sola captura por un solo importe. Enseñarlo como dos filas con la misma
   * imagen y cifras que no cuadran con ella invitaba a aprobar una y olvidar
   * la otra.
   */
  async pendientes({ pais } = {}) {
    const filas = await paymentRepository.listInReview({ pais });
    const porCarrito = new Map();
    const bandeja = [];

    for (const { proofCheck, ...resto } of filas) {
      const fila = { ...resto, revision: leerRevision(proofCheck) };
      if (!fila.cartId) {
        bandeja.push({ ...fila, carrito: null });
        continue;
      }

      const visto = porCarrito.get(fila.cartId);
      if (!visto) {
        const entrada = {
          ...fila,
          carrito: { productos: [fila.plan.name], pagos: [fila.id] },
        };
        porCarrito.set(fila.cartId, entrada);
        bandeja.push(entrada);
        continue;
      }

      visto.amountCents += fila.amountCents;
      visto.discountCents += fila.discountCents;
      visto.carrito.productos.push(fila.plan.name);
      visto.carrito.pagos.push(fila.id);
    }

    return bandeja;
  },

  /**
   * Historial: los comprobantes que ya pasaron por la bandeja.
   *
   * Se devuelve la tanda entera —las últimas doscientas— y el panel busca y
   * filtra dentro. Con este volumen, paginar contra el servidor solo añadiría
   * una espera por cada letra escrita en el buscador.
   *
   * La ruta del comprobante NO sale de aquí: es una ruta de disco y no le sirve
   * de nada a quien mira el panel. Se cambia por un booleano, que es la única
   * pregunta que hace la pantalla: ¿hay imagen que abrir?
   */
  async historial({ limit, pais, busca } = {}) {
    const pagos = await paymentRepository.listReviewed({ provider: PROVEEDORES, limit, pais, busca });

    return pagos.map(({ proofPath, ...pago }) => ({ ...pago, tieneComprobante: Boolean(proofPath) }));
  },

  /**
   * La revisión previa, antes de enviar: la web la pide al elegir la imagen
   * para avisar si no parece un comprobante y, de paso, rellenar el número de
   * operación si lo lee. No guarda nada.
   */
  async revisarAntesDeEnviar({ buffer, metodo, monto }) {
    proofStorage.comprobarImagen(buffer);
    const revision = await revisarCaptura(buffer, { amountCents: monto, metodo });
    return {
      veredicto: revision.veredicto,
      operacionLeida: revision.operacionLeida ?? null,
      montoVisto: revision.montoVisto ?? null,
    };
  },

  /**
   * El comprador retira su comprobante en revisión para poder mandar otro. Un
   * carrito se retira entero: es una sola captura. La imagen se queda, como la
   * de un rechazado, para el historial del panel.
   */
  async cancelarMio({ paymentId, userId }) {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      select: { id: true, userId: true, status: true, cartId: true },
    });
    // Uno ajeno responde igual que uno que no existe.
    if (!payment || payment.userId !== userId) throw new NotFoundError('No encontramos ese pago.');

    const ids = payment.cartId
      ? (await paymentRepository.findCart(payment.cartId)).map((fila) => fila.id)
      : [payment.id];
    const cancelados = await paymentRepository.cancelInReview(ids, userId);

    if (cancelados === 0) {
      throw new AppError('Este comprobante ya fue revisado: no se puede cancelar.', {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    logger.info({ userId, paymentId, cancelados }, 'El comprador canceló su comprobante en revisión');
    return { payment: { id: paymentId, status: 'CANCELLED' } };
  },

  contarPendientes() {
    return paymentRepository.countInReview();
  },

  /** La imagen del comprobante, para verla en el panel. */
  /**
   * Corta el paso a un administrador de país ante un pago que no entró por la
   * billetera de su país: ni ve la captura ni lo aprueba ni lo rechaza. Al
   * dueño no le afecta. Ver `middlewares/panelDePais`.
   */
  async exigirAlcance(paymentId, alcance) {
    if (!alcance?.dePais) return;
    const suyo = await prisma.payment.findFirst({
      where: { id: paymentId, ...paymentRepository.deLaBandeja(alcance.pais) },
      select: { id: true },
    });
    if (!suyo) throw new NotFoundError('No encontramos ese pago.');
  },

  async comprobante(paymentId) {
    const payment = await paymentRepository.findByIdWithPlan(paymentId);
    if (!payment || !payment.proofPath) {
      throw new NotFoundError('Ese pago no tiene comprobante.');
    }

    return { buffer: await proofStorage.leer(payment.proofPath), mime: payment.proofMime };
  },

  /**
   * Da el pago por bueno y entrega lo comprado.
   *
   * Recorre el mismo camino que un cobro de PayPal —`entregarPago`—, así que una
   * licencia comprada por Yape sale idéntica a una comprada con tarjeta: mismos
   * topes, mismo modo de entrega, misma caducidad.
   *
   * Lo que devuelve NO incluye la URL del conector aunque la entrega la genere:
   * quien está mirando esta pantalla es el administrador, no el dueño de la
   * licencia.
   */
  async aprobar({ paymentId, adminId }) {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: { plan: true, user: { select: COMPRADOR }, billetera: { select: { nombre: true } } },
    });

    if (!payment) throw new NotFoundError('No encontramos ese pago.');

    if (payment.status === 'PAID') {
      return { alreadyProcessed: true, payment: { id: payment.id, status: payment.status } };
    }

    if (payment.status !== 'IN_REVIEW') {
      throw new AppError(`Este pago está en estado ${payment.status}: no hay nada que aprobar.`, {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    // Un carrito se aprueba entero: es un solo comprobante por la suma.
    if (payment.cartId) return aprobarCarrito({ cartId: payment.cartId, adminId });

    const entrega = await entregarPago({
      payment,
      estadoEsperado: 'IN_REVIEW',
      captura: capturaManual(payment, adminId),
      notaBolsa: `Pago por ${medioDelPago(payment).nombre} confirmado a mano`,
    });

    // Sin entrega: otro administrador lo aprobó un instante antes.
    if (!entrega) {
      return { alreadyProcessed: true, payment: { id: paymentId, status: 'PAID' } };
    }

    await paymentRepository.markReviewed(paymentId, adminId);

    logger.info(
      { paymentId, adminId, plan: payment.plan.code, userId: payment.userId },
      'Pago por Yape aprobado y producto entregado',
    );

    // El correo al comprador NO se manda aquí: lo manda `entregarPago`, que es
    // el mismo punto por el que pasa un cobro de pasarela. Antes salía desde
    // aquí y decía «entra al panel y pulsa Nueva URL»; ahora lleva la URL
    // dentro, y tenía que hacerlo igual viniera de Yape o de PayPal. Dos envíos
    // en dos sitios distintos era la forma segura de que un día dijeran cosas
    // distintas.

    return {
      alreadyProcessed: false,
      payment: { id: paymentId, status: 'PAID' },
      // Solo lo que el administrador necesita ver.
      entregado: loEntregado(payment.plan, entrega),
    };
  },

  /** Rechaza el comprobante. El motivo se le enseña al comprador tal cual. */
  async rechazar({ paymentId, adminId, motivo }) {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: { plan: { select: { name: true } }, user: { select: COMPRADOR } },
    });

    if (!payment) throw new NotFoundError('No encontramos ese pago.');

    // Un carrito se rechaza entero, con un solo correo: es una sola captura.
    const filas = payment.cartId
      ? (await paymentRepository.findCart(payment.cartId)).filter((f) => f.status === 'IN_REVIEW')
      : [payment];
    const resultados = await Promise.all(
      filas.map((fila) =>
        paymentRepository.reject(fila.id, { reviewedById: adminId, reviewNote: motivo }),
      ),
    );
    const rechazado = resultados.some(Boolean);

    if (!rechazado) {
      throw new AppError(
        `Este pago está en estado ${payment.status}: ya no se puede rechazar.`,
        { statusCode: 409, code: ERROR_CODES.PAYMENT_FAILED },
      );
    }

    logger.warn({ paymentId, adminId, motivo }, 'Comprobante de Yape rechazado');

    avisar(
      payment.user.email,
      plantillas.manualPaymentRejected({
        firstName: payment.user.firstName,
        planName: payment.cartId
          ? carrito.nombreDelCarrito(filas.map((fila) => fila.plan))
          : payment.plan.name,
        motivo,
      }),
      { paymentId },
    );

    return { payment: { id: paymentId, status: 'REJECTED', reviewNote: motivo } };
  },
};

module.exports = manualService;
