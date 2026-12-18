'use strict';

const crypto = require('node:crypto');
const env = require('../../../config/env');

/**
 * Pasarela Mercado Pago (Checkout Pro con la API de Orders), en soles
 * (17-dic-2026).
 *
 * Entró para reemplazar a Culqi, que nunca llegó a cobrar en producción. El
 * comprador paga en la página de Mercado Pago (tarjeta peruana o extranjera,
 * Yape, saldo de Mercado Pago): el dato de la tarjeta no pasa nunca por este
 * servidor, y por eso no hace falta certificación PCI.
 *
 * Se usa la API de Orders (`/v1/orders`) y no la de Preferences: el panel de
 * Mercado Pago avisa que Preferences «será descontinuada pronto».
 *
 * Cómo se confirma, y por qué de dos maneras:
 *
 *  1. `createOrder` crea la orden en Mercado Pago (`type: online`,
 *     `processing_mode: manual`). Su id («ORD…») es el `orderId` de la fila;
 *     nuestra referencia (`mp_<uuid>`) va en `external_reference` solo para
 *     reconocerla en el panel. Devuelve `checkout_url`, la página de pago.
 *
 *  2. Al volver, Mercado Pago añade `order_id` a la dirección de vuelta y el
 *     navegador llama a capturar. `captureOrder` no cobra nada: lee la orden
 *     y, si está `processed`, la devuelve como captura. El importe y la moneda
 *     los comprueba `payment.service` igual que con las demás pasarelas.
 *
 *  3. Si el comprador cierra la página antes de volver, el aviso de Mercado
 *     Pago (`mercadopago.webhook`, evento «Order» configurado en el panel de la
 *     aplicación) hace ese mismo paso por él.
 *
 * Lo que nunca se cree: lo que diga el navegador o el aviso. Siempre se lee la
 * orden de la API con el Access Token.
 *
 * COBRO DENTRO DE NUESTRA VENTANA (17-dic-2026, «Checkout API» vía Orders)
 * ----------------------------------------------------------------------
 * Nuestra web ya no manda al comprador a la página de Mercado Pago: escribe la
 * tarjeta en los campos seguros de MercadoPago.js (o su celular y el código de
 * Yape) dentro de nuestra ventana, y el navegador recibe un token de un solo
 * uso. El dato de la tarjeta sigue sin pasar por aquí.
 *
 *  1. `createOrder` sin `volverA` solo inventa nuestra referencia (`mp_<uuid>`),
 *     como hacía Culqi: es el `orderId` de la fila.
 *  2. `captureOrder` con el token crea la orden en Mercado Pago ya cobrando
 *     (`processing_mode: automatic`), con el importe de la fila y nuestra
 *     referencia en `external_reference`. Respuestas comprobadas en pruebas:
 *     aprobada → 201 `processed`; rechazada → 402 con la orden en `data` y el
 *     motivo en el pago; pendiente → 201 `processing`; el banco pide 3-D
 *     Secure → 201 `action_required` con la URL de la verificación.
 *  3. Tras la verificación, el navegador vuelve a confirmar con el id de esa
 *     orden («ORD…») y aquí se lee; solo vale si su `external_reference` es
 *     la referencia de esta fila.
 *
 * Con `volverA` (Epicuro, que vive en otro sitio) sigue la página de Mercado
 * Pago de siempre: orden `manual` y `checkout_url`.
 */

const API = 'https://api.mercadopago.com';

/** Todavía no se sabe: sin pagar aún, en revisión o esperando captura. */
const EN_ESPERA = new Set(['created', 'processing', 'action_required']);
/** No se pagó: puede volver a /planes y abrir otra orden. */
const NO_PAGADA = new Set(['failed', 'canceled', 'expired']);

/** Nuestra referencia, la del cobro dentro de la ventana. */
const REFERENCIA = /^mp_[0-9a-f-]{36}$/;

const RECHAZO_GENERAL = 'Tu banco no aprobó el pago. Prueba con otra tarjeta o con Yape.';
const RECHAZO_YAPE = 'Yape no aprobó el pago. Revisa tu saldo o tu límite diario, pide un código nuevo y vuelve a intentarlo, o paga con tarjeta.';

/**
 * Lo que se le dice al comprador según el motivo del rechazo (el
 * `status_detail` del pago). Lo que no está aquí recibe el mensaje general.
 */
const MOTIVOS = [
  // El antifraude de Mercado Pago, no el banco (18-dic-2026). Repetir enseguida lo empeora.
  [/high_risk/, 'Mercado Pago no aprobó el pago por seguridad y no se te cobró nada. No lo repitas enseguida: paga con otro medio o escríbenos.'],
  [/invalid_transaction_amount/, 'Mercado Pago no acepta este importe con ese medio y no se te cobró nada. Paga con otro medio.'],
  [/insufficient_amount/, 'Tu tarjeta o tu Yape no tiene saldo suficiente. Prueba con otro medio.'],
  [/security_code/, 'Revisa el código de seguridad (CVV) de tu tarjeta.'],
  [/bad_filled_date|expir/, 'Revisa la fecha de vencimiento de tu tarjeta.'],
  [/bad_filled|invalid_card_token|card_data/, 'Revisa los datos e inténtalo de nuevo.'],
  [/call_for_authorize/, 'Tu banco pide que autorices este pago: llama a tu banco y vuelve a intentarlo.'],
  [/3ds/, 'No se completó la verificación de tu banco. Inténtalo de nuevo.'],
  [/max_attempts/, 'Superaste los intentos permitidos. Prueba con otra tarjeta o con Yape.'],
  [/duplicated/, 'Ya hiciste un pago igual hace un momento. Revisa «Mis compras» antes de repetirlo.'],
];

function motivoDelRechazo(detalle, metodo) {
  const texto = String(detalle ?? '');
  return MOTIVOS.find(([patron]) => patron.test(texto))?.[1] ?? (metodo === 'yape' ? RECHAZO_YAPE : RECHAZO_GENERAL);
}

class MercadoPagoError extends Error {
  constructor(message, { status, body, reintentable = false, userMessage = null } = {}) {
    super(message);
    this.name = 'MercadoPagoError';
    this.status = status;
    this.body = body;
    this.reintentable = reintentable;
    this.userMessage = userMessage;
  }
}

async function llamar(ruta, { method = 'GET', body, idempotencia, dispositivo } = {}) {
  const headers = {
    Authorization: `Bearer ${env.MERCADOPAGO_ACCESS_TOKEN}`,
    'Content-Type': 'application/json',
  };
  if (idempotencia) headers['X-Idempotency-Key'] = idempotencia;
  if (dispositivo) headers['X-meli-session-id'] = dispositivo;

  const response = await fetch(`${API}${ruta}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const texto = await response.text();
  let datos = null;
  try {
    datos = texto ? JSON.parse(texto) : null;
  } catch {
    datos = { raw: texto };
  }
  return { ok: response.ok, status: response.status, body: datos };
}

/** Céntimos al texto con dos decimales que pide la API de Orders ("50.00"). */
function aSoles(cents) {
  return (Math.round(cents) / 100).toFixed(2);
}

/** Soles de Mercado Pago (texto o número) a céntimos, sin coma flotante. */
function aCentimos(valor) {
  return Math.round(Number.parseFloat(valor) * 100);
}

/**
 * Adónde vuelve el comprador. Mercado Pago le añade `order_id` (y otros
 * datos que no se usan: lo único que cuenta es lo que diga la API).
 */
function urlDeVuelta(volverA) {
  return volverA ?? `${env.APP_URL.replace(/\/$/, '')}/pago/mercadopago`;
}

/** Una orden pagada, con la forma de captura que espera `payment.service`. */
function comoCaptura(orden) {
  const pago = orden.transactions?.payments?.[0] ?? null;
  const pagado = Number.parseFloat(orden.total_paid_amount);
  return {
    captured: orden.status === 'processed',
    captureId: String(pago?.id ?? orden.id),
    amountCents: aCentimos(pagado > 0 ? orden.total_paid_amount : orden.total_amount),
    currency: orden.currency,
    payerEmail: orden.payer?.email ?? null,
    status: orden.status,
    raw: {
      id: orden.id,
      status: orden.status,
      status_detail: orden.status_detail,
      total_amount: orden.total_amount,
      total_paid_amount: orden.total_paid_amount,
      currency: orden.currency,
      external_reference: orden.external_reference,
      pago: pago
        ? { id: pago.id, status: pago.status, status_detail: pago.status_detail, metodo: pago.payment_method?.id ?? null }
        : null,
    },
  };
}

/**
 * Qué hacer con una orden creada o leída en el cobro dentro de la ventana.
 * Devuelve la captura o `{ requiresAuthentication, verificacion }`; lo demás
 * es un error reintentable (la fila sigue abierta).
 */
function resultadoDelCobro(orden) {
  const pago = orden.transactions?.payments?.[0] ?? null;

  if (orden.status === 'processed') return comoCaptura(orden);

  const url = pago?.payment_method?.transaction_security?.url;
  if (orden.status === 'action_required' && typeof url === 'string' && url.startsWith('https://')) {
    return { requiresAuthentication: true, verificacion: { url, orden: String(orden.id) }, raw: { id: orden.id } };
  }

  if (EN_ESPERA.has(orden.status)) {
    throw new MercadoPagoError('El cobro de Mercado Pago quedó pendiente.', {
      body: { code: pago?.status_detail ?? `MP_${orden.status}`, id: orden.id },
      reintentable: true,
      userMessage:
        'Tu pago quedó en revisión en Mercado Pago. Apenas se apruebe, activamos tu acceso y te llega un correo. No lo repitas.',
    });
  }

  throw new MercadoPagoError('Mercado Pago no aprobó el cobro.', {
    body: { code: pago?.status_detail ?? orden.status_detail ?? `MP_${orden.status}`, id: orden.id },
    reintentable: true,
    userMessage: motivoDelRechazo(pago?.status_detail, pago?.payment_method?.id),
  });
}

/** Comprador para Mercado Pago: lo que dé la cuenta y lo que escribió en la ventana. */
function comprador(payment, datos) {
  const payer = {};
  const correo = payment.user?.email;
  if (correo) payer.email = correo;
  if (payment.user?.firstName) payer.first_name = String(payment.user.firstName).slice(0, 50);
  if (payment.user?.lastName) payer.last_name = String(payment.user.lastName).slice(0, 50);
  if (datos.documento) payer.identification = { type: datos.documento.tipo, number: datos.documento.numero };
  if (datos.celular) payer.phone = { area_code: '51', number: datos.celular };
  return payer;
}

/** Cobra con el token de la ventana: crea la orden de Mercado Pago ya cobrando. */
async function cobrarConToken(referencia, payment, datos) {
  const importe = aSoles(payment.amountCents);
  const esYape = datos.medio === 'yape';
  const titulo = (payment.plan?.name ?? 'Acosta Research').slice(0, 150);

  const cuerpo = {
    type: 'online',
    processing_mode: 'automatic',
    total_amount: importe,
    external_reference: referencia,
    description: titulo,
    payer: comprador(payment, datos),
    // Qué se compra y, en la cabecera, desde qué dispositivo: sin eso su
    // antifraude rechazaba con `high_risk` (18-dic-2026).
    items: [
      {
        title: titulo,
        unit_price: importe,
        quantity: 1,
        ...(payment.plan?.code && { external_code: String(payment.plan.code).slice(0, 30) }),
      },
    ],
    transactions: {
      payments: [
        {
          amount: importe,
          payment_method: esYape
            ? { id: 'yape', type: 'debit_card', token: datos.token, installments: 1 }
            : {
                id: datos.metodo,
                type: datos.tipo,
                token: datos.token,
                installments: datos.cuotas ?? 1,
                statement_descriptor: 'ACOSTA RESEARCH',
              },
        },
      ],
    },
  };

  // Con tarjeta se pide 3-D Secure cuando Mercado Pago vea riesgo: el banco
  // asume el contracargo. Exige captura asíncrona (su guía de 3DS).
  if (!esYape) {
    cuerpo.capture_mode = 'automatic_async';
    cuerpo.config = { online: { transaction_security: { validation: 'on_fraud_risk', liability_shift: 'required' } } };
  }

  // Un mismo token no puede cobrar dos veces: la clave depende de él. Un token
  // nuevo (otra tarjeta, otro intento) abre otra orden en Mercado Pago.
  const idempotencia = `${referencia}:${crypto.createHash('sha256').update(datos.token).digest('hex').slice(0, 24)}`;
  const { ok, status, body } = await llamar('/v1/orders', {
    method: 'POST',
    body: cuerpo,
    idempotencia,
    dispositivo: datos.dispositivo,
  });

  // El rechazo llega como 402 con la orden dentro de `data`.
  const orden = body?.id ? body : body?.data?.id ? body.data : null;
  if (orden) return resultadoDelCobro(orden);

  // Sin orden: datos que Mercado Pago no aceptó (token caducado, medio mal
  // elegido…). Se puede corregir y volver a intentar.
  throw new MercadoPagoError('Mercado Pago no aceptó el cobro.', {
    status,
    body: { code: body?.errors?.[0]?.code ?? `HTTP_${status}`, errors: body?.errors ?? null },
    reintentable: !ok && status >= 400 && status < 500,
    userMessage: 'No pudimos cobrar con esos datos. Revísalos y vuelve a intentarlo, o paga con otro medio.',
  });
}

const mercadopagoProvider = {
  code: 'MERCADOPAGO',
  label: 'Mercado Pago',
  currency: 'PEN',

  isEnabled: () => env.mercadopagoEnabled,

  /** Llave pública: la necesita el navegador para los campos seguros y Yape. */
  publicKey: () => (env.mercadopagoEnabled ? env.MERCADOPAGO_PUBLIC_KEY ?? null : null),

  /** Cobra en soles: el precio del plan tal cual, como Culqi. */
  priceForPlan(plan) {
    return plan.priceCents ?? null;
  },

  /**
   * Sin `volverA` (nuestra web): solo la referencia; se cobra en
   * `captureOrder` con el token de la ventana. Con `volverA` (Epicuro): crea la
   * orden para la página de Mercado Pago. Todavía no se cobra nada.
   */
  async createOrder({ plan, amountCents, volverA }) {
    const referencia = `mp_${crypto.randomUUID()}`;
    if (!volverA) return { orderId: referencia, approveUrl: null };

    const titulo = (plan.words > 0 ? `${plan.name} · ${plan.words} palabras` : plan.name).slice(0, 150);
    const importe = aSoles(amountCents);
    const vuelta = urlDeVuelta(volverA);

    const { ok, status, body } = await llamar('/v1/orders', {
      method: 'POST',
      idempotencia: referencia,
      body: {
        type: 'online',
        processing_mode: 'manual',
        total_amount: importe,
        external_reference: referencia,
        description: titulo,
        items: [{ title: titulo, unit_price: importe, quantity: 1 }],
        config: {
          online: { success_url: vuelta, failure_url: vuelta, pending_url: vuelta, auto_return: 'approved' },
        },
      },
    });

    if (!ok || !body?.id || !body?.checkout_url) {
      throw new MercadoPagoError('Mercado Pago no pudo abrir el pago.', { status, body });
    }

    return { orderId: String(body.id), approveUrl: body.checkout_url };
  },

  /**
   * Lee la orden en Mercado Pago. No cobra: el cobro ya ocurrió (o no) en su
   * página.
   *
   *  · processed         → captura, que `payment.service` comprueba y entrega;
   *  · en espera         → error reintentable con «pendiente»: la fila sigue
   *                        abierta y el aviso la entregará cuando se pague;
   *  · fallida/cancelada → error reintentable: puede volver a intentarlo;
   *  · reembolsada…      → error: no hay nada que entregar.
   */
  async captureOrder(orderId, { payment, mercadopago: datos } = {}) {
    if (REFERENCIA.test(orderId)) {
      // Vuelta de la verificación del banco (o el aviso): se lee esa orden, y
      // solo cuenta si es la de esta fila.
      if (datos?.orden) {
        const orden = await this.consultarOrden(datos.orden);
        if (orden.external_reference !== orderId) {
          // Reintentable: un id equivocado no debe dar por fallido el pago.
          throw new MercadoPagoError('La orden de Mercado Pago no es la de este pago.', {
            body: { code: 'MP_ORDEN_AJENA', id: datos.orden },
            reintentable: true,
            userMessage: 'No pudimos comprobar ese pago. Vuelve a intentarlo o escríbenos.',
          });
        }
        return resultadoDelCobro(orden);
      }
      if (!datos?.token) {
        throw new MercadoPagoError('Falta el token de Mercado Pago.', {
          body: { code: 'MP_SIN_TOKEN' },
          reintentable: true,
          userMessage: 'Escribe los datos de tu tarjeta o de tu Yape para pagar.',
        });
      }
      return cobrarConToken(orderId, payment, datos);
    }

    const orden = await this.consultarOrden(orderId);

    if (orden.status === 'processed') return comoCaptura(orden);

    if (EN_ESPERA.has(orden.status)) {
      const sinPagar = orden.status === 'created';
      throw new MercadoPagoError('La orden de Mercado Pago no está pagada todavía.', {
        body: { code: `MP_${orden.status}`, status_detail: orden.status_detail, id: orden.id },
        reintentable: true,
        userMessage: sinPagar
          ? 'Todavía no vemos tu pago en Mercado Pago. Si ya pagaste, espera un minuto y vuelve a comprobar.'
          : 'Tu pago está pendiente en Mercado Pago. Apenas se apruebe, activamos tu acceso y te llega un correo.',
      });
    }

    if (NO_PAGADA.has(orden.status)) {
      throw new MercadoPagoError('Mercado Pago no cobró la orden.', {
        body: { code: orden.status_detail ?? `MP_${orden.status}`, id: orden.id },
        reintentable: true,
        userMessage: 'Tu banco no aprobó el pago. Prueba con otra tarjeta o con Yape.',
      });
    }

    // refunded, charged_back: no hay nada que entregar.
    throw new MercadoPagoError(`La orden de Mercado Pago está en estado ${orden.status}.`, {
      body: { code: `MP_${orden.status}`, id: orden.id },
    });
  },

  /** Una orden por su id. La usan la captura y el aviso. */
  async consultarOrden(id) {
    const { ok, status, body } = await llamar(`/v1/orders/${encodeURIComponent(id)}`);
    if (!ok || !body?.id) {
      throw new MercadoPagoError('Mercado Pago no devolvió la orden.', { status, body });
    }
    return body;
  },
};

module.exports = { mercadopagoProvider, MercadoPagoError, comoCaptura };
