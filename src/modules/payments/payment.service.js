'use strict';

const crypto = require('node:crypto');
const logger = require('../../config/logger');
const { ERROR_CODES, ROLES } = require('../../config/constants');
const billingRepository = require('../billing/billing.repository');
const { enPrueba, visiblePara } = require('../billing/plan.visibilidad');
const billingService = require('../billing/billing.service');
const discountService = require('../billing/discount.service');
const licenseRepository = require('../licensing/license.repository');
const acostaiaPlanes = require('../acostaia/acostaia.planes');
const huellaPlanes = require('../huella/huella.planes');
const prepararRepository = require('../preparar/preparar.repository');
const paymentRepository = require('./payment.repository');
const proofStorage = require('./proof.storage');
const constancia = require('./payment.constancia');
const { entregarPago } = require('./payment.delivery');
const carrito = require('./payment.carrito');
const { comprobarRenovacion } = require('./payment.renovacion');
const { avisarAlAdmin } = require('../../lib/notify');
const { getProvider, enabledProviders } = require('./providers');
const { AppError, NotFoundError, ValidationError } = require('../../shared/errors/AppError');
const suscripcionService = require('../suscripciones/suscripcion.service');

/**
 * Cuánto se deja abierta una orden de pasarela antes de darla por abandonada.
 * Aprobar en PayPal o pasar el 3-D Secure de Culqi lleva minutos; dos horas
 * sobran. Cerrarla no puede costarle a nadie una compra: con intención CAPTURE
 * no se cobra nada hasta que este servidor captura, y si el comprador aprueba
 * después, `captureOrder` la acepta igual (ver `SE_PUEDE_CAPTURAR`).
 */
const ABANDONADA_TRAS_MS = 2 * 60 * 60 * 1000;

/**
 * Estados desde los que se confirma un cobro. CANCELLED entra a propósito: la
 * limpieza (o un segundo clic en el botón) puede cerrar una orden que el
 * comprador sí terminó de aprobar en la ventana de PayPal, y rechazarle el
 * cobro ahí sería dejarlo sin comprar.
 */
const SE_PUEDE_CAPTURAR = new Set(['PENDING', 'CANCELLED']);

/** Pasarela pedida, siempre que exista y tenga credenciales. */
function obtenerPasarela(code) {
  const provider = getProvider(code);

  if (!provider || !provider.isEnabled()) {
    throw new AppError('El pago en línea no está disponible ahora mismo.', {
      statusCode: 503,
      code: ERROR_CODES.PAYMENT_UNAVAILABLE,
    });
  }

  return provider;
}

/**
 * Lo que se devuelve tras un cobro correcto, y también al reintentarlo.
 * `entrega` trae la bolsa o la licencia según el plan que se compró.
 */
async function resultadoDeCompra(userId, entrega = {}) {
  return { ...entrega, balance: await billingService.getBalance(userId) };
}

/** Reconstruye lo entregado por un pago ya confirmado, para un reintento. */
async function entregaDeUnPago(payment) {
  if (payment.wordPackId) {
    return { pack: await paymentRepository.findPack(payment.wordPackId) };
  }
  if (payment.docPackId) {
    return { membresia: await prepararRepository.buscarPack(payment.docPackId) };
  }
  if (payment.licenseId) {
    // La URL no se puede reconstruir: del token solo se guarda el hash. El
    // comprador la vuelve a obtener regenerándola desde su cuenta.
    return { license: await licenseRepository.findById(payment.licenseId), connectorUrl: null };
  }
  // El plan de Epicuro no deja enlace en el pago: se lee el de la cuenta.
  if (acostaiaPlanes.esPlanDeEpicuro(payment.plan) && payment.status === 'PAID') {
    return { epicuro: await acostaiaPlanes.deUsuario(payment.userId) };
  }
  if (huellaPlanes.esPlanDeHuella(payment.plan) && payment.status === 'PAID') {
    return { huella: await huellaPlanes.deUsuario(payment.userId) };
  }
  return {};
}

/**
 * La rebaja del código en la moneda en que cobra la pasarela.
 *
 * `discount.service` la da en soles (`amountCents`) y en dólares
 * (`discountUsdCents`). PayPal cobra en dólares; Culqi, en soles. Restar la
 * de dólares a un precio en soles cobraría de más o de menos.
 */
function rebajaEnLaMoneda(descuento, moneda) {
  if (!descuento) return 0;
  return moneda === 'USD' ? descuento.discountUsdCents : descuento.amountCents;
}

/**
 * Cobra en la pasarela y comprueba que lo cobrado es lo que se abrió.
 *
 * Es el mismo paso para una compra suelta y para un carrito: `filas` son los
 * pagos que cubre el cobro (uno, o todos los del carrito) y `pagoParaPasarela`
 * el que se le enseña a la pasarela, con el importe total. Si algo falla, se
 * marcan TODAS las filas: un carrito no se cobra a medias.
 *
 * Devuelve la captura, o `{ requiresAuthentication }` si el banco pide 3-D
 * Secure y todavía no se cobró nada.
 */
async function cobrar({ provider, orderId, userId, pagoParaPasarela, filas, datosDelCobro }) {
  const fallar = (datos) => Promise.all(filas.map((fila) => paymentRepository.fail(fila.id, datos)));
  const esperado = filas.reduce((suma, fila) => suma + fila.amountCents, 0);

  let captura;
  try {
    captura = await provider.captureOrder(orderId, { payment: pagoParaPasarela, ...datosDelCobro });
  } catch (error) {
    // El banco rechazó ESTA tarjeta: el pago sigue abierto para que pruebe
    // con otra sin empezar la compra de nuevo. Solo se anota el motivo.
    if (error.reintentable) {
      await paymentRepository.noteAttempt(pagoParaPasarela.id, {
        errorCode:
          error.body?.decline_code ??
          error.body?.code ??
          error.body?.type ??
          error.body?.details?.[0]?.issue ??
          'DECLINED',
        rawResponse: error.body,
      });
      logger.warn(
        { detalle: error.body, userId, orderId, provider: provider.code },
        'La pasarela rechazó el cobro; el pago sigue abierto para reintentar',
      );
      throw new AppError(
        error.userMessage ?? 'Tu banco no aprobó el pago. Prueba con otra tarjeta o con Yape.',
        {
          statusCode: 402,
          code: ERROR_CODES.PAYMENT_DECLINED,
          ...(error.medioNoDisponible && {
            details: [{ field: 'payment.method', code: 'MEDIO_NO_DISPONIBLE', message: error.userMessage }],
          }),
        },
      );
    }

    await fallar({ errorCode: 'GATEWAY_ERROR', rawResponse: error.body });
    logger.error(
      { err: error, detalle: error.body, userId, orderId },
      'La pasarela rechazó el cobro',
    );
    throw new AppError('El pago no se pudo completar. No se te ha cobrado nada.', {
      statusCode: 400,
      code: ERROR_CODES.PAYMENT_FAILED,
    });
  }

  // El banco pide 3-D Secure: todavía no se cobró nada y el pago sigue
  // pendiente. El navegador pasa la verificación y vuelve a llamar.
  if (captura.requiresAuthentication) return captura;

  if (!captura.captured) {
    await fallar({ errorCode: captura.status ?? 'NOT_COMPLETED', rawResponse: captura.raw });
    throw new AppError('El pago quedó sin completar. Inténtalo de nuevo.', {
      statusCode: 400,
      code: ERROR_CODES.PAYMENT_FAILED,
    });
  }

  // El importe cobrado tiene que ser exactamente el que abrimos. Si no
  // cuadra, no se entrega nada y queda registrado para revisarlo a mano.
  if (captura.amountCents !== esperado || captura.currency !== pagoParaPasarela.currency) {
    await fallar({ errorCode: 'AMOUNT_MISMATCH', rawResponse: captura.raw });
    logger.error(
      {
        userId,
        orderId,
        esperado: `${esperado} ${pagoParaPasarela.currency}`,
        cobrado: `${captura.amountCents} ${captura.currency}`,
      },
      'El importe cobrado no coincide con el de la orden',
    );
    throw new AppError('El importe cobrado no coincide. Escríbenos y lo revisamos.', {
      statusCode: 409,
      code: ERROR_CODES.PAYMENT_FAILED,
    });
  }

  return captura;
}

/**
 * Mercado Pago: la verificación del banco se abre en una URL suya, dentro de
 * nuestra ventana. El navegador necesita esa URL y el id de la orden para
 * confirmar al terminar. Culqi no manda nada: su 3DS lo abre su librería.
 */
function verificacionDe(captura) {
  return captura.verificacion ? { verificacion: captura.verificacion } : {};
}

/** Lo entregado por una fila del carrito, con el producto al que corresponde. */
function lineaEntregada(fila, entrega) {
  return { plan: { code: fila.plan.code, name: fila.plan.name }, ...entrega };
}

/**
 * Confirma el cobro de un carrito y entrega cada producto.
 *
 * Se cobra UNA vez por la suma y luego se entrega fila a fila, cada una en su
 * transacción y por el mismo `entregarPago` de una compra suelta. Una por una y
 * no a la vez: si el carrito trae dos licencias, la segunda tiene que ver ya
 * creada la primera.
 *
 * Si una entrega falla después de cobrar, las demás siguen: el dinero ya
 * entró y lo que sí se pudo entregar no se le quita. La que falló queda
 * pendiente y se avisa al administrador para resolverla a mano.
 */
async function capturarCarrito({ provider, orderId, userId, cartId, datosDelCobro }) {
  const filas = carrito.ordenarFilas(await paymentRepository.findCart(cartId), orderId);
  const lider = filas[0];

  if (filas.every((fila) => fila.status === 'PAID')) {
    const items = await Promise.all(
      filas.map(async (fila) => lineaEntregada(fila, await entregaDeUnPago(fila))),
    );
    return { alreadyProcessed: true, items, ...(await resultadoDeCompra(userId)) };
  }

  const porCobrar = filas.filter((fila) => fila.status !== 'PAID');
  if (porCobrar.some((fila) => !SE_PUEDE_CAPTURAR.has(fila.status))) {
    throw new AppError('Este pago ya no se puede confirmar. Empieza una compra nueva.', {
      statusCode: 409,
      code: ERROR_CODES.PAYMENT_FAILED,
    });
  }

  const total = filas.reduce((suma, fila) => suma + fila.amountCents, 0);
  const captura = await cobrar({
    provider,
    orderId,
    userId,
    // La pasarela ve un solo pago por el total, con el nombre de todo lo que lleva.
    pagoParaPasarela: {
      ...lider,
      amountCents: total,
      plan: carrito.planDelCarrito(filas.map((fila) => fila.plan)),
    },
    filas,
    datosDelCobro,
  });

  if (captura.requiresAuthentication) {
    return { alreadyProcessed: false, requiresAuthentication: true, ...verificacionDe(captura) };
  }

  const items = [];
  const fallidas = [];

  for (const fila of filas) {
    if (fila.status === 'PAID') {
      items.push(lineaEntregada(fila, await entregaDeUnPago(fila)));
      continue;
    }

    try {
      const entrega = await entregarPago({
        payment: fila,
        captura,
        estadoEsperado: fila.status,
        notaBolsa: `Pago en línea con ${provider.label} (carrito)`,
      });
      // Sin entrega: otra petición simultánea ya cerró esta fila.
      items.push(lineaEntregada(fila, entrega ?? (await entregaDeUnPago(fila))));
    } catch (error) {
      fallidas.push(fila);
      logger.error(
        { err: error, paymentId: fila.id, cartId, orderId, plan: fila.plan.code },
        'Carrito cobrado pero una de sus entregas falló',
      );
    }
  }

  if (fallidas.length > 0) {
    const nombres = fallidas.map((fila) => fila.plan.name);
    avisarAlAdmin({
      titulo: 'Carrito cobrado con una entrega pendiente',
      mensaje: `${nombres.join(', ')} · pedido ${orderId}`,
      etiquetas: ['warning'],
    });
    throw new AppError(
      `Cobramos tu pago, pero no pudimos activar ${nombres.join(' y ')}. ` +
        'Ya nos llegó el aviso y lo activamos a mano; si te urge, escríbenos por WhatsApp.',
      { statusCode: 500, code: ERROR_CODES.PAYMENT_FAILED },
    );
  }

  logger.info(
    { userId, orderId, cartId, captureId: captura.captureId, productos: filas.length },
    'Carrito cobrado y entregado',
  );

  return { alreadyProcessed: false, items, ...(await resultadoDeCompra(userId)) };
}

const paymentService = {
  /** Pasarelas que el navegador puede ofrecer. Vacío = solo pago manual. */
  listProviders() {
    return enabledProviders().map((provider) => ({
      code: provider.code,
      label: provider.label,
      currency: provider.currency,
      // Solo la pasarela que abre su formulario en el navegador (Culqi) la
      // necesita. Es la llave pública: no protege nada por sí sola.
      ...(provider.publicKey ? { publicKey: provider.publicKey() } : {}),
      // Hotmart: se paga en su página y solo vende algunos planes, uno por pago.
      ...(provider.confirmaPorAviso ? { confirmaPorAviso: true } : {}),
      ...(provider.soloCompraSuelta ? { soloCompraSuelta: true } : {}),
      ...(provider.sinDescuentos ? { sinDescuentos: true } : {}),
      ...(provider.planesQueVende ? { planes: provider.planesQueVende() } : {}),
    }));
  },

  /**
   * Abre una orden en la pasarela. Todavía no se cobra nada: solo se reserva el
   * importe, que lo calcula el servidor a partir del plan. El navegador manda
   * el código del plan, nunca el precio.
   */
  async createOrder({ userId, email, planCode, providerCode, discountCode, volverA }) {
    const provider = obtenerPasarela(providerCode);

    const plan = await billingRepository.findPlanByCode(planCode);
    // Uno en prueba no está a la venta aunque esté activo: no sale en la web,
    // y escribir su código a mano no lo convierte en comprable. La excepción
    // (15-dic-2026) es quien está en su lista: así se prueba un cobro real.
    if (!plan || !plan.active || (enPrueba(plan) && !visiblePara(plan, email))) {
      throw new NotFoundError(`No existe un plan activo con el código ${planCode}.`);
    }

    await comprobarRenovacion(userId, plan);

    const precioBase = provider.priceForPlan(plan);
    if (!precioBase || precioBase <= 0) {
      throw new AppError(`El plan ${plan.name} no se puede pagar con ${provider.label}.`, {
        statusCode: 409,
        code: ERROR_CODES.PLAN_NOT_PURCHASABLE,
      });
    }

    // Hotmart cobra su precio fijo: un código no se podría restar, y aceptarlo
    // en silencio le haría creer al comprador que pagó menos.
    if (provider.sinDescuentos && discountCode) {
      throw new AppError(
        `Los códigos de descuento no se aplican al pagar con ${provider.label}. Quita el código o elige otro medio de pago.`,
        { statusCode: 409, code: ERROR_CODES.PLAN_NOT_PURCHASABLE },
      );
    }

    // El descuento lo resuelve el servidor a partir del código: el navegador
    // manda el código, nunca el importe rebajado.
    const descuento = await discountService.resolve({ code: discountCode, plan });
    const rebaja = rebajaEnLaMoneda(descuento, provider.currency);
    const amountCents = precioBase - rebaja;

    let orden;
    try {
      // `volverA`: adónde regresa el comprador desde la página de la pasarela
      // (Mercado Pago). Solo lo manda el servidor (Epicuro), nunca el navegador.
      orden = await provider.createOrder({ plan, amountCents, referencia: userId, volverA });
    } catch (error) {
      logger.error(
        { err: error, detalle: error.body, userId, plan: plan.code },
        'La pasarela no pudo crear la orden',
      );
      throw new AppError('No pudimos iniciar el pago. Vuelve a intentarlo en un momento.', {
        statusCode: 502,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    const payment = await paymentRepository.create({
      userId,
      planId: plan.id,
      provider: provider.code,
      providerOrderId: orden.orderId,
      amountCents,
      currency: provider.currency,
      discountCodeId: descuento?.id ?? null,
      discountCents: rebaja,
    });

    // Las órdenes que dejó abiertas antes (doble clic, o cerró la ventana y
    // volvió a pulsar) ya no las va a terminar: se cierran para que no queden
    // como «pendientes» en el panel. Si fallara, la compra sigue igual.
    await paymentRepository
      .cancelOtherOpen({ userId, provider: provider.code, exceptId: payment.id })
      .catch((error) => logger.warn({ err: error, userId }, 'No se cerraron las órdenes anteriores'));

    logger.info(
      { userId, plan: plan.code, provider: provider.code, orderId: orden.orderId },
      'Orden de pago creada',
    );

    return {
      paymentId: payment.id,
      orderId: orden.orderId,
      approveUrl: orden.approveUrl,
      embedUrl: orden.embedUrl ?? null,
      amountCents,
      currency: provider.currency,
      discount: descuento ? { code: descuento.code, amountCents: rebaja } : null,
      plan: { code: plan.code, name: plan.name, words: plan.words },
    };
  },

  /**
   * Abre UNA orden en la pasarela por todo el carrito.
   *
   * Cada producto queda en su propia fila, con su precio y su descuento, y la
   * orden se abre por la suma. Las filas se guardan juntas o no se guarda
   * ninguna.
   */
  async createCartOrder({ userId, items, providerCode, discountCode }) {
    const provider = obtenerPasarela(providerCode);

    if (provider.soloCompraSuelta) {
      throw new AppError(
        `Con ${provider.label} se paga un producto a la vez. Compra cada uno por separado o elige otro medio de pago.`,
        { statusCode: 409, code: ERROR_CODES.PLAN_NOT_PURCHASABLE },
      );
    }

    const { lineas, delTotal } = await carrito.resolverLineas(items, {
      userId,
      precio: (plan) => provider.priceForPlan(plan),
      rebaja: (descuento) => rebajaEnLaMoneda(descuento, provider.currency),
      medio: provider.label,
      discountCode,
    });
    const amountCents = lineas.reduce((suma, linea) => suma + linea.amountCents, 0);
    const planDelCarrito = carrito.planDelCarrito(lineas.map((linea) => linea.plan));

    let orden;
    try {
      orden = await provider.createOrder({ plan: planDelCarrito, amountCents, referencia: userId });
    } catch (error) {
      logger.error(
        { err: error, detalle: error.body, userId, plan: planDelCarrito.name },
        'La pasarela no pudo crear la orden del carrito',
      );
      throw new AppError('No pudimos iniciar el pago. Vuelve a intentarlo en un momento.', {
        statusCode: 502,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    const cartId = crypto.randomUUID();
    const filas = await paymentRepository.createCart(
      lineas.map((linea, i) => ({
        userId,
        planId: linea.plan.id,
        provider: provider.code,
        // Ver `carrito.ordenarFilas`: la pareja (pasarela, orden) es única.
        providerOrderId: i === 0 ? orden.orderId : `${orden.orderId}#${i + 1}`,
        amountCents: linea.amountCents,
        currency: provider.currency,
        discountCodeId: carrito.codigoDeLaFila(linea, delTotal),
        discountCents: linea.rebaja,
        cartId,
      })),
    );

    await paymentRepository
      .cancelOtherOpen({
        userId,
        provider: provider.code,
        exceptId: filas[0].id,
        exceptCartId: cartId,
      })
      .catch((error) => logger.warn({ err: error, userId }, 'No se cerraron las órdenes anteriores'));

    logger.info(
      { userId, cartId, productos: lineas.length, provider: provider.code, orderId: orden.orderId },
      'Orden de carrito creada',
    );

    return {
      paymentId: filas[0].id,
      orderId: orden.orderId,
      approveUrl: orden.approveUrl,
      embedUrl: orden.embedUrl ?? null,
      amountCents,
      currency: provider.currency,
      discount: carrito.resumenDelTotal(delTotal),
      plan: { code: planDelCarrito.code, name: planDelCarrito.name, words: 0 },
      items: carrito.resumenDeLineas(lineas),
    };
  },

  /**
   * Confirma el cobro y entrega la bolsa.
   *
   * Aquí es donde de verdad se mueve el dinero, así que el orden importa: se
   * cobra, se comprueba que lo cobrado coincide con lo que este servidor había
   * calculado, y solo entonces se entrega. Repetir la llamada no duplica nada.
   */
  async captureOrder({ userId, orderId, providerCode, datosDelCobro = {} }) {
    const provider = obtenerPasarela(providerCode);

    // Hotmart lo confirma su webhook: desde el navegador no se cobra nada.
    if (provider.confirmaPorAviso) {
      throw new AppError(`Los pagos con ${provider.label} se confirman solos al aprobarse.`, {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    // Se mira antes de tocar nada: sin token no hay cobro posible, y dejar que
    // la pasarela lo rechace marcaría el pago como fallido sin motivo.
    if (provider.needsToken && !datosDelCobro.token) {
      throw new ValidationError([
        { field: 'body.token', message: 'Falta el token del formulario de pago.' },
      ]);
    }

    const payment = await paymentRepository.findByOrderId(provider.code, orderId);

    // Comprobar el dueño evita que una orden ajena entregue palabras aquí.
    if (!payment || payment.userId !== userId) {
      throw new NotFoundError('No encontramos ese pago.');
    }

    // Un carrito se cobra por la suma y entrega cada producto: ver `capturarCarrito`.
    if (payment.cartId) {
      return capturarCarrito({
        provider,
        orderId,
        userId,
        cartId: payment.cartId,
        datosDelCobro,
      });
    }

    if (payment.status === 'PAID') {
      const entrega = await entregaDeUnPago(payment);
      return { alreadyProcessed: true, ...(await resultadoDeCompra(userId, entrega)) };
    }

    if (!SE_PUEDE_CAPTURAR.has(payment.status)) {
      throw new AppError('Este pago ya no se puede confirmar. Empieza una compra nueva.', {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    // Cobro mensual (10-nov-2026): con tarjeta y la casilla aceptada, primero se
    // guarda la tarjeta en Culqi y el cargo se hace con ella; así después se
    // puede suscribir. Sin la casilla, o con Yape, es el pago único de siempre.
    const conSuscripcion = suscripcionService.aplica({ provider, payment, datosDelCobro });
    let datosParaCobrar = datosDelCobro;
    if (conSuscripcion) {
      const tarjeta = await suscripcionService.prepararTarjeta({ payment, ...datosDelCobro });
      if (tarjeta.requiresAuthentication) {
        return { alreadyProcessed: false, requiresAuthentication: true };
      }
      datosParaCobrar = { ...datosDelCobro, token: tarjeta.cardId };
    }

    const captura = await cobrar({
      provider,
      orderId,
      userId,
      pagoParaPasarela: payment,
      filas: [payment],
      datosDelCobro: datosParaCobrar,
    });

    if (captura.requiresAuthentication) {
      return { alreadyProcessed: false, requiresAuthentication: true, ...verificacionDe(captura) };
    }

    // Un plan de licencia entrega acceso al conector; uno de palabras, una
    // bolsa. De eso se encarga `payment.delivery`, que es el mismo camino que
    // recorre la aprobación de un Yape: lo que se entrega no puede depender de
    // por dónde se pagó.
    //
    // En la bolsa se anota el precio del plan en soles, como en las
    // activaciones manuales: el importe real en dólares vive en `payments`.
    const entrega = await entregarPago({
      payment,
      captura,
      estadoEsperado: payment.status,
      notaBolsa: `Pago en línea con ${provider.label}`,
    });

    // Sin entrega: otra petición simultánea ya cerró este pago. No es un error.
    if (!entrega) {
      const actual = await paymentRepository.findByOrderId(provider.code, orderId);
      const yaEntregado = actual ? await entregaDeUnPago(actual) : {};
      return { alreadyProcessed: true, ...(await resultadoDeCompra(userId, yaEntregado)) };
    }

    logger.info(
      { userId, orderId, captureId: captura.captureId, plan: payment.plan.code },
      'Cobro confirmado y bolsa entregada',
    );

    // Entregado el primer mes, se crea la suscripción en Culqi. No lanza: si
    // Culqi falla, queda anotado y se avisa al administrador.
    if (conSuscripcion) await suscripcionService.activar(payment.id);

    return { alreadyProcessed: false, ...(await resultadoDeCompra(userId, entrega)) };
  },

  /**
   * El usuario cerró la ventana de la pasarela sin pagar, o el botón de PayPal
   * dio error. `motivo` es lo que dijo el botón: queda en el log y en el pago,
   * porque esos errores pasan en el navegador y el servidor no los veía.
   */
  async cancelOrder({ userId, orderId, providerCode, motivo = null }) {
    const provider = obtenerPasarela(providerCode);
    const payment = await paymentRepository.findByOrderId(provider.code, orderId);

    if (!payment || payment.userId !== userId) {
      throw new NotFoundError('No encontramos ese pago.');
    }

    // Un carrito se abandona entero: la orden de la pasarela es una sola.
    if (payment.cartId) {
      await paymentRepository.cancelCart(payment.cartId, userId, motivo);
    } else {
      await paymentRepository.cancel(payment.id, userId, motivo);
    }
    if (motivo) {
      logger.warn({ userId, orderId, provider: provider.code, motivo }, 'El botón de pago dio error');
    }
  },

  /**
   * Cierra las órdenes de pasarela que nadie terminó. La llama el servidor
   * cada media hora: sin esto, cada ventana de PayPal cerrada en el móvil sin
   * pasar por «cancelar» dejaba una fila «pendiente» para siempre.
   */
  async cerrarAbandonadas(ahora = new Date()) {
    const cerradas = await paymentRepository.cancelAbandoned({
      antesDe: new Date(ahora.getTime() - ABANDONADA_TRAS_MS),
    });
    if (cerradas > 0) logger.info({ cerradas }, 'Órdenes de pago abandonadas cerradas');
    return cerradas;
  },

  /**
   * La constancia de pago en PDF. La descarga el comprador desde «Mis compras»
   * —también la de pagos anteriores a que existiera— o un administrador desde
   * el panel. Se genera al vuelo: no se guarda ningún archivo.
   */
  async constancia({ id, userId, role }) {
    const pago = await paymentRepository.findForConstancia(id);

    // Un pago ajeno responde igual que uno inexistente: no se confirma que exista.
    if (!pago || (pago.userId !== userId && role !== ROLES.ADMIN)) {
      throw new NotFoundError('No encontramos ese pago.');
    }

    if (!constancia.tieneConstancia(pago)) {
      throw new AppError('Este pago todavía no tiene constancia: aún no está confirmado.', {
        statusCode: 409,
        code: ERROR_CODES.PAYMENT_FAILED,
      });
    }

    return {
      nombre: constancia.nombreDeArchivo(pago),
      pdf: await constancia.generarConstancia(pago),
    };
  },

  listForUser(userId) {
    return paymentRepository.listForUser(userId);
  },

  listRecent({ pais, sinYape } = {}) {
    return paymentRepository.listRecent({ pais, sinYape });
  },

  /**
   * Borra un apunte de cobro del historial. Solo ADMIN.
   *
   * Existe porque el historial se llena de intentos que no llegaron a nada
   * —órdenes de PayPal abandonadas, pruebas— y un libro de cuentas que no se
   * puede limpiar deja de leerse, que es peor que no tenerlo.
   *
   * BORRA EL APUNTE, NO LA ENTREGA. Si ese pago activó una licencia o una bolsa
   * de palabras, siguen vivas: la relación la guarda el pago, así que al
   * desaparecer solo se pierde el rastro de por dónde entró el dinero. Por eso
   * queda escrito en el log con quién lo borró y de cuánto era: es lo único que
   * sobrevive.
   */
  async remove({ id, byId }) {
    const pago = await paymentRepository.findForRemoval(id);
    if (!pago) throw new NotFoundError('Ese pago no existe.');

    await paymentRepository.remove(id);

    // El comprobante de Yape se va con el apunte: sin la fila a la que
    // pertenece, esa imagen ya no es el justificante de nada.
    // Salvo que otra fila del mismo carrito la siga usando: la comparten.
    if (pago.proofPath && (await paymentRepository.countByProofPath(pago.proofPath)) === 0) {
      await proofStorage.borrar(pago.proofPath);
    }

    logger.warn(
      {
        paymentId: pago.id,
        provider: pago.provider,
        status: pago.status,
        amountCents: pago.amountCents,
        currency: pago.currency,
        comprador: pago.user?.email ?? pago.payerEmail,
        entrego: pago.licenseId ?? pago.wordPackId ?? pago.docPackId ?? null,
        borradoPor: byId,
      },
      'Pago borrado del historial desde el panel',
    );

    return { id: pago.id };
  },
};

module.exports = paymentService;
