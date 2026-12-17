'use strict';

const logger = require('../../config/logger');
const { sendMail } = require('../../lib/mailer');
const plantillas = require('../../lib/emailTemplates');
const billingService = require('../billing/billing.service');
const discountService = require('../billing/discount.service');
const licenseService = require('../licensing/license.service');
const licenseRepository = require('../licensing/license.repository');
const prepararService = require('../preparar/preparar.service');
const prepararRepository = require('../preparar/preparar.repository');
const referidosService = require('../referidos/referidos.service');
const acostaiaPlanes = require('../acostaia/acostaia.planes');
const huellaPlanes = require('../huella/huella.planes');
const paymentRepository = require('./payment.repository');
const { etiquetarCliente } = require('../../shared/utils/paisDelCliente');
const constancia = require('./payment.constancia');

/**
 * Avisa al comprador de lo que acaba de recibir, sin bloquear.
 *
 * Un fallo del correo no puede tumbar nada: para cuando esto se ejecuta, el
 * cobro ya está confirmado y lo comprado ya está entregado en la base de datos.
 * Se registra en el log —que es donde se mira si alguien reclama que no le
 * llegó— y se sigue.
 *
 * El caso de la licencia es el delicado: ese correo lleva la URL del conector y
 * es el único sitio donde esa URL vuelve a existir, porque del token solo se
 * guarda el hash. Si el envío falla, al comprador le queda «Nueva URL» en su
 * panel; por eso ese botón no se quita.
 */
function avisarAlComprador(payment, entrega) {
  const usuario = payment.user;

  if (!usuario?.email) {
    logger.warn({ paymentId: payment.id }, 'Entrega sin correo del comprador: no se avisa');
    return;
  }

  // Yape se aprueba a mano y horas después; una pasarela cobra al instante. El
  // correo lo dice de forma distinta en cada caso.
  // Western Union también se aprueba a mano, así que lleva la frase de Yape.
  const via = ['YAPE', 'WESTERN_UNION', 'BILLETERA'].includes(payment.provider) ? 'yape' : 'online';
  const datos = { firstName: usuario.firstName, planName: payment.plan.name, via };

  let mensaje;

  if (entrega.license) {
    mensaje = entrega.renovada
      ? plantillas.licenseRenewed({ ...datos, expiresAt: entrega.license.expiresAt })
      : plantillas.licenseReady({
          ...datos,
          connectorUrl: entrega.connectorUrl,
          expiresAt: entrega.license.expiresAt,
        });
  } else if (entrega.membresia) {
    // La membresía de «Preparar documento». Un solo correo para la compra y
    // para la renovación: lo único que cambia es el titular, porque lo que
    // recibe es lo mismo —no hay ninguna URL nueva que mandarle—.
    mensaje = plantillas.documentosReady({
      ...datos,
      docsPorMes: entrega.membresia.docsPorMes,
      expiresAt: entrega.membresia.expiresAt,
      renovada: Boolean(entrega.renovada),
    });
  } else if (entrega.epicuro) {
    // El plan de Epicuro.ai (10-nov-2026).
    mensaje = plantillas.epicuroReady({
      ...datos,
      expiresAt: entrega.epicuro.expiresAt,
      renovada: Boolean(entrega.epicuro.renovada),
    });
  } else if (entrega.huella) {
    // El plan «Huella IA · 20 al día» (10-dic-2026).
    mensaje = plantillas.huellaReady({
      ...datos,
      topeDiario: entrega.huella.topeDiario,
      expiresAt: entrega.huella.expiresAt,
      renovada: Boolean(entrega.huella.renovada),
    });
  } else if (entrega.pack) {
    mensaje = plantillas.wordsReady({
      ...datos,
      words: entrega.pack.wordsTotal,
      expiresAt: entrega.pack.expiresAt,
    });
  } else {
    return;
  }

  // La IA que venía incluida en un plan de licencia (oferta de tesis + IA) lleva
  // su propio correo, sin constancia: la constancia ya va con el de la licencia.
  if (entrega.license && entrega.epicuro) {
    sendMail({
      to: usuario.email,
      ...plantillas.epicuroReady({ ...datos, expiresAt: entrega.epicuro.expiresAt, renovada: false }),
    }).catch((error) => {
      logger.error({ err: error, paymentId: payment.id }, 'No se pudo enviar el correo de la IA incluida');
    });
  }

  adjuntarConstancia(payment.id)
    .then((attachments) => sendMail({ to: usuario.email, ...mensaje, attachments }))
    .catch((error) => {
      logger.error(
        { err: error, paymentId: payment.id, userId: payment.userId },
        'No se pudo enviar el correo de entrega al comprador',
      );
    });
}

/**
 * La constancia de pago en PDF, para adjuntarla al correo de entrega.
 *
 * Por eso solo la reciben por correo los pagos NUEVOS: este correo sale una vez,
 * al entregar. Los antiguos la descargan desde «Mis compras» en la web.
 *
 * Se lee el pago otra vez porque el que trae la entrega es el de ANTES de
 * cobrar: sin fecha de pago ni número de operación. Si algo falla aquí, el
 * correo sale igual sin adjunto: la entrega importa más que el PDF, y la
 * constancia sigue disponible en la web.
 */
async function adjuntarConstancia(paymentId) {
  try {
    const pago = await paymentRepository.findForConstancia(paymentId);
    if (!constancia.tieneConstancia(pago)) return [];

    return [
      {
        filename: constancia.nombreDeArchivo(pago),
        content: await constancia.generarConstancia(pago),
        contentType: 'application/pdf',
      },
    ];
  } catch (error) {
    logger.error({ err: error, paymentId }, 'No se pudo generar la constancia para el correo');
    return [];
  }
}

/**
 * Lo que se entrega cuando un pago se da por bueno.
 *
 * Vive aparte porque ahora hay DOS caminos que llegan aquí —el cobro de PayPal
 * y la aprobación a mano de un Yape— y tienen que entregar exactamente lo
 * mismo. Duplicar este bloque era la forma segura de que dentro de un mes una
 * licencia comprada por Yape saliera con topes distintos que la misma comprada
 * con tarjeta.
 *
 * Todo lo que toca la base de datos va dentro de la transacción de `settle`:
 * o el pago queda cobrado y lo comprado entregado, o no ocurre ninguna de las
 * dos cosas. Lo único que se hace fuera es preparar la licencia, porque su
 * token tiene que generarse una sola vez para poder devolver la URL.
 */
/**
 * La IA que un plan incluye además de lo suyo (`incluyeEpicuro`), o null. Se
 * entrega con los días y el nivel de ese plan de Epicuro, y solo con la primera
 * compra de ese producto (ver `acostaia.planes.regalar`).
 */
async function entregarIaIncluida(payment, tx) {
  const codigo = payment.plan.incluyeEpicuro;
  if (!codigo) return null;
  const planIa = await tx.plan.findUnique({ where: { code: codigo } });
  if (!acostaiaPlanes.esPlanDeEpicuro(planIa)) {
    logger.warn({ plan: payment.plan.code, incluyeEpicuro: codigo }, 'El plan incluido no es de Epicuro: no se entrega');
    return null;
  }
  return acostaiaPlanes.regalar(
    { userId: payment.userId, plan: planIa, productCode: payment.plan.productCode ?? payment.plan.code },
    tx,
  );
}

/** «Cortesía (antes US$ 46.30)», sin pisar la nota que ya tuviera el pago. */
function notaDeCortesia(payment) {
  const simbolo = payment.currency === 'USD' ? 'US$' : 'S/';
  const nota = `Cortesía (antes ${simbolo} ${(payment.amountCents / 100).toFixed(2)})`;
  return payment.reviewNote ? `${payment.reviewNote} · ${nota}` : nota;
}

async function entregarPago({ payment, captura, estadoEsperado = 'PENDING', notaBolsa }) {
  const esLicencia = payment.plan.kind === 'LICENSE';
  const esMembresia = payment.plan.kind === 'DOCUMENTO';
  const esEpicuro = acostaiaPlanes.esPlanDeEpicuro(payment.plan);
  const esHuella = huellaPlanes.esPlanDeHuella(payment.plan);

  const licenciaPreparada = esLicencia
    ? await licenseService.prepareForPurchase({
        userId: payment.userId,
        productCode: payment.plan.productCode ?? payment.plan.code,
        // La duración no se pasa: la resuelve el propio servicio desde el plan.
        // Tesis en pareja (10-dic-2026): la licencia deja añadir un compañero.
        pareja: Boolean(payment.plan.pareja),
      })
    : null;

  // Fuera de la transacción, igual que la licencia: decidir si es compra o
  // renovación es una LECTURA, y hacerla dentro alargaría la transacción por
  // nada. Lo que escribe sí va dentro.
  const membresiaPreparada = esMembresia
    ? await prepararService.prepararParaCompra({ userId: payment.userId, plan: payment.plan })
    : null;

  // Lo que de verdad cuenta como cobrado: 0 si la billetera es de cortesía.
  let importeCobrado = payment.amountCents;

  const entrega = await paymentRepository.settle({
    paymentId: payment.id,
    estadoEsperado,
    captura,
    entregar: async (tx) => {
      // El código solo se gasta si el pago llegó a confirmarse.
      if (payment.discountCodeId) {
        await discountService.registrarUso(payment.discountCodeId, tx);
        // Quien paga con el descuento de un administrador de país queda como
        // cliente suyo.
        const codigo = await tx.discountCode.findUnique({
          where: { id: payment.discountCodeId },
          select: { pais: true },
        });
        await etiquetarCliente(payment.userId, codigo?.pais, tx);
      }

      // Y quien paga por la billetera de un país, lo mismo.
      if (payment.billeteraId) {
        const billetera = await tx.billetera.findUnique({
          where: { id: payment.billeteraId },
          select: { pais: true, cortesia: true },
        });
        await etiquetarCliente(payment.userId, billetera?.pais, tx);

        // Billetera de cortesía (17-nov-2026: Deuna, por ahora): el comprador
        // paga y recibe lo mismo, pero no cuenta como venta. Importe 0 es lo
        // que ventas, caja, boletas y constancia ya leen como cortesía.
        if (billetera?.cortesia && importeCobrado > 0) {
          await tx.payment.update({
            where: { id: payment.id },
            data: { amountCents: 0, reviewNote: notaDeCortesia(payment) },
          });
          importeCobrado = 0;
        }
      }

      if (esLicencia) {
        // Plan de tesis + IA (10-nov-2026): la oferta entrega además un plan de
        // Epicuro (la IA del primer mes). Dentro de la transacción, como todo.
        const epicuro = await entregarIaIncluida(payment, tx);

        // Renovar alarga la licencia que ya tiene; comprar por primera vez
        // emite una nueva. La diferencia la decidió `prepareForPurchase`.
        //
        // En una renovación NO se devuelve `connectorUrl`, y es a propósito:
        // el token no cambia, así que la URL que el comprador ya tiene sigue
        // siendo la buena. Mandarle una nueva le haría pensar que la anterior
        // dejó de servir.
        if (licenciaPreparada.renovacion) {
          const { licenseId, expiresAt, topes, pareja } = licenciaPreparada.renovacion;
          const license = await licenseRepository.extend(licenseId, { expiresAt, topes, pareja }, tx);
          return {
            enlace: { licenseId: license.id },
            resultado: { license, renovada: true, ...(epicuro && { epicuro }) },
          };
        }

        const license = await licenseRepository.create(licenciaPreparada.data, tx);
        return {
          enlace: { licenseId: license.id },
          resultado: { license, connectorUrl: licenciaPreparada.connectorUrl, ...(epicuro && { epicuro }) },
        };
      }

      if (esMembresia) {
        // El plan se adjunta a mano: `crearPack` y `extenderPack` devuelven la
        // fila pelada, y la web enseña «ya tienes X con el plan Y». Se coge del
        // pago y no de otra consulta, que es el mismo plan por definición.
        const conPlan = (fila, renovada) => ({
          enlace: { docPackId: fila.id },
          resultado: {
            membresia: { ...fila, plan: { code: payment.plan.code, name: payment.plan.name } },
            ...(renovada ? { renovada: true } : {}),
          },
        });

        // Renovar alarga la que tiene, por lo mismo que la licencia: dejarle
        // dos membresías haría que el cupo del mes se contara sobre una de las
        // dos y la otra no sirviera para nada.
        if (membresiaPreparada.renovacion) {
          const { packId, expiresAt, docsPorMes } = membresiaPreparada.renovacion;
          const membresia = await prepararRepository.extenderPack(
            packId,
            { expiresAt, docsPorMes },
            tx,
          );
          return conPlan(membresia, true);
        }

        const membresia = await prepararRepository.crearPack(
          {
            ...membresiaPreparada.data,
            paymentMethod: payment.provider,
            paymentRef: captura.captureId,
            amountCents: importeCobrado,
            note: notaBolsa,
          },
          tx,
        );
        return conPlan(membresia, false);
      }

      if (esEpicuro) {
        // Sin columna en `payments`: el pago ya dice qué plan era, y la fila de
        // Epicuro es una por cuenta (ver `acostaia.planes`).
        const epicuro = await acostaiaPlanes.entregar({ userId: payment.userId, plan: payment.plan }, tx);
        return { enlace: {}, resultado: { epicuro } };
      }

      if (esHuella) {
        // Igual que Epicuro: una fila por cuenta, sin columna en `payments`.
        const huella = await huellaPlanes.entregar({ userId: payment.userId, plan: payment.plan }, tx);
        return { enlace: {}, resultado: { huella } };
      }

      const pack = await tx.wordPack.create({
        data: billingService.packDataForPlan({
          userId: payment.userId,
          plan: payment.plan,
          paymentMethod: payment.provider,
          paymentRef: captura.captureId,
          note: notaBolsa,
        }),
      });

      return { enlace: { wordPackId: pack.id }, resultado: { pack } };
    },
  });

  // El aviso va FUERA de la transacción a propósito: solo se avisa de lo que ya
  // está cerrado en la base de datos. Y solo si hubo entrega —si `settle`
  // devolvió null, otra petición cobró este pago un instante antes y el correo
  // ya salió con ella, así que aquí no se manda un duplicado.
  if (entrega) avisarAlComprador(payment, entrega);

  // ¿Llegó invitado por otro tesista? Su primera licencia reparte los días del
  // referido. Una renovación no: el premio es por traer a alguien nuevo. Sin
  // await y sin riesgo: `premiarCompra` nunca lanza.
  if (entrega?.license && !entrega.renovada) {
    referidosService.premiarCompra({
      userId: payment.userId,
      licenseId: entrega.license.id,
      paymentId: payment.id,
    });
  }

  return entrega;
}

module.exports = { entregarPago };
