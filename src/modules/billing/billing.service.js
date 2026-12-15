'use strict';

const env = require('../../config/env');
const logger = require('../../config/logger');
const { ERROR_CODES } = require('../../config/constants');
const billingRepository = require('./billing.repository');
const { enPrueba, visiblePara } = require('./plan.visibilidad');
const userRepository = require('../users/user.repository');
const { AppError, NotFoundError } = require('../../shared/errors/AppError');

function sumarDias(fecha, dias) {
  return new Date(fecha.getTime() + dias * 24 * 60 * 60 * 1000);
}

const billingService = {
  listPlans() {
    return billingRepository.listPlans();
  },

  /**
   * La lista pública y, si hay sesión, los planes en prueba de ese correo
   * (15-dic-2026: un plan de S/1 para probar el cobro). Sin correo es la
   * pública, exactamente. La lista de correos no sale nunca hacia la web.
   */
  async listPlansPara(email) {
    const publicos = await billingRepository.listPlans();
    if (!email) return publicos;
    const suyos = (await billingRepository.listPlansEnPrueba())
      .filter((plan) => visiblePara(plan, email))
      .map(({ soloPara, ...plan }) => plan);
    return [...publicos, ...suyos];
  },

  /**
   * Plan activo por su código. Lanza si no existe: lo usan las compras.
   *
   * Uno en prueba cuenta como inexistente: no está a la venta aunque esté activo.
   */
  async findPlan(code) {
    const plan = await billingRepository.findPlanByCode(code);
    if (!plan || !plan.active || enPrueba(plan)) {
      throw new NotFoundError(`No existe un plan activo con el código ${code}.`);
    }
    return plan;
  },

  /**
   * Datos de una bolsa nueva a partir de un plan. La regla de caducidad vive
   * aquí y en un solo sitio: la usan tanto la activación manual como la
   * pasarela de pago.
   */
  packDataForPlan({ userId, plan, paymentMethod, paymentRef, amountCents, note, grantedById }) {
    return {
      userId,
      planId: plan.id,
      wordsTotal: plan.words,
      expiresAt: sumarDias(new Date(), plan.durationDays),
      paymentMethod,
      paymentRef,
      amountCents: amountCents ?? plan.priceCents,
      note,
      grantedById,
    };
  },

  /**
   * Saldo del usuario: palabras que puede consumir ahora mismo, sumando todas
   * sus bolsas vigentes.
   */
  async getBalance(userId) {
    const bolsas = await billingRepository.findUsablePacks(userId);

    const disponibles = bolsas.reduce(
      (total, bolsa) => total + Math.max(bolsa.wordsTotal - bolsa.wordsUsed, 0),
      0,
    );

    // La caducidad que más apremia es la de la bolsa que antes vence.
    const proximaCaducidad = bolsas.length > 0 ? bolsas[0].expiresAt : null;

    return {
      wordsAvailable: disponibles,
      maxWordsPerRequest: env.REWRITE_MAX_WORDS_PER_REQUEST,
      expiresAt: proximaCaducidad,
      packs: await billingRepository.listPacksForUser(userId),
    };
  },

  /**
   * Activa una bolsa para un usuario. Hoy la llama un administrador tras
   * confirmar un Yape o una transferencia; cuando haya pasarela, la llamará
   * el webhook de pago con los mismos datos.
   */
  async grantPack({ email, planCode, paymentMethod, paymentRef, amountCents, note, grantedById }) {
    const user = await userRepository.findByEmail(email);
    if (!user) {
      throw new NotFoundError(`No hay ninguna cuenta con el correo ${email}.`);
    }

    const plan = await billingRepository.findPlanByCode(planCode);
    if (!plan || !plan.active || enPrueba(plan)) {
      throw new NotFoundError(`No existe un plan activo con el código ${planCode}.`);
    }

    const pack = await billingRepository.createPack(
      this.packDataForPlan({
        userId: user.id,
        plan,
        paymentMethod,
        paymentRef,
        amountCents,
        note,
        grantedById,
      }),
    );

    logger.info(
      { userId: user.id, email: user.email, plan: plan.code, palabras: plan.words, paymentRef },
      'Bolsa de palabras activada',
    );

    return { user: { id: user.id, email: user.email }, pack };
  },

  /**
   * Prueba gratuita al crear la cuenta. Solo una vez por usuario: si ya la tuvo,
   * no se repite aunque se vuelva a llamar.
   */
  async grantTrial(userId) {
    const plan = await billingRepository.findPlanByCode(env.TRIAL_PLAN_CODE);
    if (!plan || !plan.active) return null;

    const yaLaTuvo = await billingRepository.hasEverHadPlan(userId, plan.id);
    if (yaLaTuvo) return null;

    return billingRepository.createPack(
      this.packDataForPlan({
        userId,
        plan,
        paymentMethod: 'CORTESIA',
        note: 'Prueba gratuita al crear la cuenta',
      }),
    );
  },

  /** Comprueba que hay saldo antes de gastar dinero en la llamada al modelo. */
  async assertBalance(userId, palabras) {
    const { wordsAvailable, expiresAt } = await this.getBalance(userId);

    if (wordsAvailable <= 0) {
      throw new AppError(
        'No te quedan palabras disponibles. Recarga tu plan para seguir reescribiendo.',
        { statusCode: 402, code: ERROR_CODES.NO_BALANCE, details: { wordsAvailable: 0 } },
      );
    }

    if (palabras > wordsAvailable) {
      throw new AppError(
        `Te quedan ${wordsAvailable} palabras y este texto tiene ${palabras}.`,
        {
          statusCode: 402,
          code: ERROR_CODES.NO_BALANCE,
          details: { wordsAvailable, wordsRequested: palabras, expiresAt },
        },
      );
    }

    return wordsAvailable;
  },

  /**
   * Aparta las palabras ANTES de gastar dinero en la llamada al modelo.
   *
   * Comprobar el saldo y descontar después dejaba pasar cinco peticiones a la
   * vez con saldo para una: las cinco leían el mismo saldo y las cinco pasaban.
   * Reservar es la única forma de que el que llega segundo vea el saldo del
   * primero, porque el descuento va condicionado dentro del propio UPDATE.
   *
   * Si el reescritor falla se devuelven con `devolverPalabras`, así que para el
   * usuario sigue valiendo lo de siempre: lo que no salió, no se cobra.
   */
  async reservarPalabras(userId, palabras) {
    const reservadas = await billingRepository.consumeWords(userId, palabras);

    if (reservadas < palabras) {
      // No cabía: se devuelve lo poco que se hubiera llegado a apartar y se
      // responde con el saldo de verdad, ya sin la reserva.
      if (reservadas > 0) await billingRepository.devolverPalabras(userId, reservadas);
      const { wordsAvailable, expiresAt } = await this.getBalance(userId);

      throw new AppError(
        wordsAvailable <= 0
          ? 'No te quedan palabras disponibles. Recarga tu plan para seguir reescribiendo.'
          : `Te quedan ${wordsAvailable} palabras y este texto tiene ${palabras}.`,
        {
          statusCode: 402,
          code: ERROR_CODES.NO_BALANCE,
          details: { wordsAvailable, wordsRequested: palabras, expiresAt },
        },
      );
    }

    return reservadas;
  },

  /** Devuelve a sus bolsas las palabras reservadas para algo que no salió. */
  devolverPalabras(userId, palabras) {
    return billingRepository.devolverPalabras(userId, palabras);
  },

  consumeWords(userId, palabras) {
    return billingRepository.consumeWords(userId, palabras);
  },

  listRecentPacks() {
    return billingRepository.listRecentPacks();
  },
};

module.exports = billingService;
