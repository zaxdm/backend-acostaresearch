'use strict';

const logger = require('../../config/logger');
const prisma = require('../../lib/prisma');
const { AppError, NotFoundError } = require('../../shared/errors/AppError');
const paymentService = require('../payments/payment.service');
const { productoDelPlan } = require('../payments/providers/hotmart.productos');
const acostaiaPlanes = require('./acostaia.planes');

/**
 * Comprar un método desde Epicuro (AcostaIA), sin salir de su página (7-nov-2026).
 *
 * No hay un cobro nuevo: se usan `paymentService.createOrder` y `captureOrder`
 * con Culqi, los mismos de /planes. Mismo precio (el del plan, nunca el que
 * diga el navegador), descuentos, renovación, correo con el conector, boleta
 * y protección contra cobros dobles.
 *
 * La compra queda a nombre de la cuenta de acostaresearch.com con el correo
 * VERIFICADO del usuario de Epicuro (lo garantiza el servidor de Epicuro, que
 * es el único que llega aquí, con la clave interna). Si no tiene cuenta, se le
 * crea sin contraseña: entra después con Google o con «olvidé mi contraseña».
 * Así le llega su correo con el conector, la boleta sale a su nombre y la
 * compra le sirve también en Claude, ChatGPT y Grok.
 */

const PASARELA = 'CULQI';
/** Hotmart (10-nov-2026): para los planes de Epicuro. Lleva a su página de pago y vuelve. */
const HOTMART = 'HOTMART';
/**
 * Mercado Pago (17-dic-2026): reemplaza a Culqi. Como Culqi, se cobra dentro de
 * la página de Epicuro (campos seguros, Yape con código, 3-D Secure en un iframe).
 */
const MERCADOPAGO = 'MERCADOPAGO';
const EN_LA_PAGINA = new Set([PASARELA, MERCADOPAGO]);

/** Su cuenta de acostaresearch.com por el correo; `crear` la hace si no existe. */
async function compradorDe({ email, nombre, apellido }, { crear }) {
  const correo = email.trim().toLowerCase();
  const usuario = await prisma.user.findUnique({
    where: { email: correo },
    select: { id: true, status: true, deletedAt: true },
  });
  if (usuario) {
    if (usuario.deletedAt || usuario.status !== 'ACTIVE') {
      throw new AppError('La cuenta de acostaresearch.com con tu correo no está activa. Escríbenos para ayudarte.', {
        statusCode: 409,
        code: 'CUENTA_INACTIVA',
      });
    }
    return usuario;
  }
  if (!crear) throw new NotFoundError('No encontramos ese pago.');

  try {
    const nuevo = await prisma.user.create({
      data: {
        email: correo,
        firstName: (nombre || 'Usuario').slice(0, 80),
        lastName: (apellido || '').slice(0, 80),
        // El correo lo verificó Epicuro antes de dejarle comprar.
        emailVerifiedAt: new Date(),
      },
      select: { id: true },
    });
    // Un registro a medias con ese correo chocaría con esta cuenta al verificarse.
    await prisma.pendingRegistration.deleteMany({ where: { email: correo } }).catch(() => undefined);
    await require('../licensing/activar-pendientes')({ id: nuevo.id, email: correo });
    logger.info({ userId: nuevo.id }, 'Cuenta creada al comprar desde Epicuro');
    return nuevo;
  } catch (error) {
    // Dos compras a la vez: la segunda se queda con la cuenta que creó la primera.
    if (error?.code !== 'P2002') throw error;
    return prisma.user.findUnique({ where: { email: correo }, select: { id: true } });
  }
}

const acostaiaCompras = {
  /**
   * Abre la orden: el importe lo calcula el servidor a partir del plan. Con
   * `pasarela: 'HOTMART'` devuelve `approveUrl`, la página de pago de Hotmart
   * con nuestra referencia; el aviso de Hotmart entrega la compra.
   */
  async orden({ email, nombre, apellido, planCode, discountCode, pasarela }) {
    const comprador = await compradorDe({ email, nombre, apellido }, { crear: true });
    const orden = await paymentService.createOrder({
      userId: comprador.id,
      planCode,
      providerCode: pasarela === HOTMART || pasarela === MERCADOPAGO ? pasarela : PASARELA,
      discountCode,
    });
    return {
      orderId: orden.orderId,
      ...(pasarela === HOTMART && { approveUrl: orden.approveUrl }),
      amountCents: orden.amountCents,
      currency: orden.currency,
      discount: orden.discount,
      plan: orden.plan,
    };
  },

  /**
   * Cobra con el token de Culqi (o vuelve tras la verificación 3-D Secure) y
   * entrega lo de siempre. Devuelve la licencia comprada, para que Epicuro la
   * vincule al momento.
   */
  async cobrar({ email, orderId, token, deviceFingerprint, authentication3DS, pasarela, mercadopago }) {
    const comprador = await compradorDe({ email }, { crear: false });
    const conMercadoPago = pasarela === MERCADOPAGO;
    const resultado = await paymentService.captureOrder({
      userId: comprador.id,
      orderId,
      providerCode: EN_LA_PAGINA.has(pasarela) ? pasarela : PASARELA,
      datosDelCobro: conMercadoPago
        ? { mercadopago }
        : {
            token,
            email: email.trim().toLowerCase().slice(0, 50),
            ...(deviceFingerprint && { deviceFingerprint }),
            ...(authentication3DS && { authentication3DS }),
          },
    });
    if (resultado.requiresAuthentication) {
      // Mercado Pago: la página del banco que Epicuro abre en su ventana.
      return { requiresAuthentication: true, ...(resultado.verificacion && { verificacion: resultado.verificacion }) };
    }
    return {
      requiresAuthentication: false,
      alreadyProcessed: Boolean(resultado.alreadyProcessed),
      licenseId: resultado.license?.id ?? null,
      productCode: resultado.license?.productCode ?? null,
      // Plan de Epicuro.ai: el nivel y hasta cuándo, para activarlo al momento.
      epicuro: resultado.epicuro
        ? { nivel: resultado.epicuro.nivel, expiresAt: resultado.epicuro.expiresAt }
        : null,
    };
  },

  /**
   * Los planes de Epicuro.ai a la venta, con su precio de la base (nada escrito
   * a mano en Epicuro) y si se pueden pagar con Hotmart.
   */
  async planes() {
    const filas = await prisma.plan.findMany({
      where: { kind: 'EPICURO', active: true, soloPara: null },
      orderBy: { sortOrder: 'asc' },
      select: { code: true, name: true, productCode: true, priceCents: true, currency: true, durationDays: true },
    });
    const hotmartActivo = paymentService.listProviders().some((p) => p.code === HOTMART);
    return filas.map((p) => ({
      code: p.code,
      nombre: p.name,
      nivel: p.productCode,
      priceCents: p.priceCents,
      currency: p.currency,
      dias: p.durationDays,
      hotmart: hotmartActivo && Boolean(productoDelPlan(p.code)),
    }));
  },

  /** El plan vigente de Epicuro.ai de ese correo, o null. */
  planDe({ email }) {
    return acostaiaPlanes.deCorreo(email);
  },

  /**
   * Un código del plan de Huella IA pedido desde el panel de Epicuro
   * (11-dic-2026): cortesía, igual que si lo creara /admin. Se apunta a nombre
   * del administrador de aquí con ese correo, si lo hay. El plan es el de
   * Huella que esté a la venta (hoy «Huella IA · 20 al día»).
   */
  async codigoHuella({ email, nota, creadoPor }) {
    // eslint-disable-next-line global-require
    const licenseService = require('../licensing/license.service');
    const plan = await prisma.plan.findFirst({
      where: { kind: 'HUELLA', active: true },
      orderBy: { createdAt: 'asc' },
      select: { code: true, name: true },
    });
    if (!plan) throw new NotFoundError('No hay ningún plan de Huella IA a la venta.');
    const admin = await prisma.user.findUnique({ where: { email: creadoPor }, select: { id: true, role: true } });

    const resultado = await licenseService.generateCodes({
      productCode: plan.code,
      buyerEmail: email ?? null,
      note: [nota, `desde Epicuro (${creadoPor})`].filter(Boolean).join(' · '),
      createdById: admin?.role === 'ADMIN' ? admin.id : null,
      paymentMethod: 'CORTESIA',
      revisarRepetidos: true,
    });
    logger.info({ plan: plan.code, conCorreo: Boolean(email), creadoPor }, 'Código de Huella pedido desde Epicuro');
    return {
      codigo: resultado.codes[0],
      plan: plan.name,
      enviadoA: resultado.enviadoA ?? null,
      activado: resultado.envios?.[0]?.activado === true,
    };
  },

  /**
   * Las llaves públicas (no protegen nada por sí solas): `publicKey` la de Culqi y
   * `mercadopago` la de Mercado Pago, que manda si está. null si no hay ninguna.
   */
  pasarela() {
    const activos = paymentService.listProviders();
    const culqi = activos.find((p) => p.code === PASARELA)?.publicKey ?? null;
    const mercadopago = activos.find((p) => p.code === MERCADOPAGO)?.publicKey ?? null;
    if (!culqi && !mercadopago) return null;
    return { publicKey: culqi, ...(mercadopago && { mercadopago }) };
  },
};

module.exports = acostaiaCompras;
