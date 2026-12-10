'use strict';

const env = require('./config/env');
const logger = require('./config/logger');
const prisma = require('./lib/prisma');
const createApp = require('./app');
const { verifyTransport } = require('./lib/mailer');
const { avisarAlProgramador } = require('./lib/notify');
const comprobarBase = require('./lib/comprobarBase');
const { INTERVALO_MS, crearVigia } = require('./lib/vigiaBase');
const { vigilarBloqueos } = require('./lib/vigiaBloqueo');
const wordPool = require('./lib/wordPool');
const ventasService = require('./modules/ventas/ventas.service');
const paymentService = require('./modules/payments/payment.service');
const avisosService = require('./modules/avisos/avisos.service');
const sunatService = require('./modules/sunat/sunat.service');
const tributosService = require('./modules/tributos/tributos.service');

/** Cada cuánto se mira si toca la pasada diaria de correos de avance. */
const AVISOS_MS = 60 * 60 * 1000;
const whatsappService = require('./modules/whatsapp/whatsapp.service');
const socialService = require('./modules/social-bot/social.service');
const socialRuntime = require('./modules/social-bot/social.runtime');

/** Cada cuánto se mira si terminó un mes de ventas que haya que cerrar. */
const CIERRE_DE_MES_MS = 3 * 60 * 60 * 1000;

/** Cada cuánto se cierran las órdenes de pasarela abandonadas. */
const ORDENES_ABANDONADAS_MS = 30 * 60 * 1000;

/** Cada cuánto se emiten las boletas de las ventas nuevas (si SUNAT_ACTIVO). */
const BOLETAS_MS = 5 * 60 * 1000;

/** Cada cuánto se mira si toca avisar de la declaración del 621. */
const DECLARACION_MS = 60 * 60 * 1000;

/** Cada cuánto se borran las conversaciones de WhatsApp fuera de plazo. */
const PURGA_WHATSAPP_MS = 24 * 60 * 60 * 1000;

async function bootstrap() {
  // Fallar aquí y no en la primera petición si la BD no responde.
  await prisma.$connect();
  logger.info('Conexión con la base de datos establecida');

  // No bloquea el arranque: solo deja constancia en el log de si el correo saldrá.
  await verifyTransport();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(`API escuchando en http://localhost:${env.PORT}${env.API_PREFIX} [${env.NODE_ENV}]`);
  });

  /**
   * Las conexiones con Caddy se mantienen abiertas MÁS que en Caddy.
   *
   * Caddy reutiliza una conexión libre hasta 2 minutos; Node, por defecto, la
   * cierra a los 5 segundos. Si Caddy manda una petición justo cuando Node la
   * cierra, la conexión se corta y el cliente recibe un 502. Pasaba sobre todo en
   * el conector. Con más margen en Node, siempre cierra Caddy primero.
   */
  server.keepAliveTimeout = 130_000;
  server.headersTimeout = 131_000;

  // Si algo deja el hilo parado más de 2 segundos, se avisa al programador.
  const bloqueos = vigilarBloqueos(logger);

  // El vigilante de la base: pregunta cada medio minuto aunque no haya nadie en
  // la web, y avisa al móvil si deja de contestar. El `catch` no sobra: una
  // promesa rechazada sin manejar tumba el proceso, y ningún aviso vale eso.
  const vigilar = crearVigia({ comprobar: comprobarBase, avisar: avisarAlProgramador });
  const vigia = setInterval(() => {
    vigilar().catch((error) => logger.error({ err: error }, 'El vigilante de la base falló'));
  }, INTERVALO_MS);
  vigia.unref();

  // Los correos según el avance del tesista (y los días de referidos que
  // esperaban). Se mira cada hora; la pasada sale una vez al día, a partir de
  // las 9 de Lima. Ver `modules/avisos`.
  const estadoAvisos = { ultimoDia: null };
  const pasarAvisos = () =>
    avisosService
      .pasadaProgramada(estadoAvisos)
      .catch((error) => logger.error({ err: error }, 'La pasada de correos de avance falló'));
  const avisosDeAvance = setInterval(pasarAvisos, AVISOS_MS);
  avisosDeAvance.unref();
  setTimeout(pasarAvisos, 5 * 60_000).unref();

  // El cierre de ventas del mes: en cuanto termina un mes (hora de Lima), su
  // PDF queda guardado. Mirar cada tres horas basta; el panel también cierra
  // lo pendiente al abrir «Ventas mensuales».
  const cerrarMeses = () =>
    ventasService
      .cerrarPendientes()
      .catch((error) => logger.error({ err: error }, 'No se pudo cerrar el mes de ventas'));
  const cierreDeMes = setInterval(cerrarMeses, CIERRE_DE_MES_MS);
  cierreDeMes.unref();
  setTimeout(cerrarMeses, 60_000).unref();

  // Las órdenes de PayPal/Culqi que nadie terminó (ventana cerrada en el
  // móvil, tarjeta rechazada dentro de PayPal) se cierran solas. La primera
  // pasada, al minuto de arrancar, limpia también las que ya había.
  const cerrarAbandonadas = () =>
    paymentService
      .cerrarAbandonadas()
      .catch((error) => logger.error({ err: error }, 'No se cerraron las órdenes abandonadas'));
  const ordenesAbandonadas = setInterval(cerrarAbandonadas, ORDENES_ABANDONADAS_MS);
  ordenesAbandonadas.unref();
  setTimeout(cerrarAbandonadas, 60_000).unref();

  // Las cuotas mensuales de Culqi: el webhook las anota al momento; esta pasada
  // diaria recupera las que se hayan perdido. La primera, a los tres minutos.
  const conciliarSuscripciones = () =>
    require('./modules/suscripciones/suscripcion.service')
      .conciliarTodas()
      .catch((error) => logger.error({ err: error }, 'No se conciliaron las suscripciones'));
  const suscripciones = setInterval(conciliarSuscripciones, 24 * 60 * 60 * 1000);
  suscripciones.unref();
  setTimeout(conciliarSuscripciones, 180_000).unref();

  // Huella IA «20 al día» (10-dic-2026): aviso 3 días antes de que venza. Cada
  // hora; cada fecha se avisa una sola vez. La primera, a los cuatro minutos.
  const avisarHuella = () =>
    require('./modules/huella/huella.avisos')
      .avisarPorVencer()
      .catch((error) => logger.error({ err: error }, 'No se pasaron los avisos de Huella por vencer'));
  const avisosHuella = setInterval(avisarHuella, 60 * 60 * 1000);
  avisosHuella.unref();
  setTimeout(avisarHuella, 240_000).unref();

  // Las conversaciones de WhatsApp se guardan WHATSAPP_RETENCION_DIAS y se
  // borran solas. Una vez al día basta; la primera, a los dos minutos.
  const purgarWhatsapp = () =>
    whatsappService
      .purgar()
      .catch((error) => logger.error({ err: error }, 'No se purgaron las conversaciones de WhatsApp'));
  const purgaWhatsapp = setInterval(purgarWhatsapp, PURGA_WHATSAPP_MS);
  purgaWhatsapp.unref();
  setTimeout(purgarWhatsapp, 120_000).unref();
  const purgarSocial = () => socialService.purgar().catch((error) =>
    logger.error({ err: error }, 'No se purgó el historial del bot de redes'));
  setInterval(purgarSocial, PURGA_WHATSAPP_MS).unref();
  setTimeout(purgarSocial, 150_000).unref();
  const procesarRedes = () => socialRuntime.pasar().catch((error) =>
    logger.error({ codigo: error.code || 'SOCIAL_QUEUE_ERROR' }, 'No se pudo procesar la cola de redes'));
  const colaRedes = setInterval(procesarRedes, 2000);
  colaRedes.unref();
  setTimeout(procesarRedes, 5000).unref();

  // Las boletas de SUNAT: cada cinco minutos se emiten las de las ventas nuevas
  // y se reenvían las que no llegaron. Con SUNAT_ACTIVO=false no hace nada.
  const emitirBoletas = () =>
    sunatService.pasada().catch((error) => logger.error({ err: error }, 'La pasada de boletas falló'));
  const boletas = setInterval(emitirBoletas, BOLETAS_MS);
  boletas.unref();
  setTimeout(emitirBoletas, 90_000).unref();

  // Los avisos de la declaración mensual del 621: sin fecha de vencimiento, a 5
  // días y a 1 día. Cada uno sale una vez. Ver `modules/tributos`.
  const avisarDeclaracion = () =>
    tributosService
      .pasadaDeAvisos()
      .catch((error) => logger.error({ err: error }, 'La pasada de avisos de la declaración falló'));
  const declaracion = setInterval(avisarDeclaracion, DECLARACION_MS);
  declaracion.unref();
  setTimeout(avisarDeclaracion, 3 * 60_000).unref();

  // Apagado ordenado: se dejan terminar las peticiones en curso.
  const shutdown = (signal) => async () => {
    logger.info(`${signal} recibido, cerrando servidor…`);
    clearInterval(vigia);
    clearInterval(bloqueos);
    clearInterval(avisosDeAvance);
    clearInterval(avisosHuella);
    clearInterval(cierreDeMes);
    clearInterval(ordenesAbandonadas);
    clearInterval(purgaWhatsapp);
    clearInterval(colaRedes);
    clearInterval(boletas);
    clearInterval(declaracion);
    server.close(async () => {
      await wordPool.cerrar();
      await prisma.$disconnect();
      logger.info('Servidor cerrado correctamente');
      process.exit(0);
    });
    setTimeout(() => {
      logger.error('Cierre forzado tras agotar el tiempo de espera');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGTERM', shutdown('SIGTERM'));
  process.on('SIGINT', shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Promesa rechazada sin manejar');
    process.exit(1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Excepción no capturada');
    process.exit(1);
  });
}

bootstrap().catch((error) => {
  logger.fatal({ err: error }, 'No se pudo iniciar el servidor');
  process.exit(1);
});
