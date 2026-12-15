'use strict';

const asyncHandler = require('../../shared/http/asyncHandler');
const { ok, created } = require('../../shared/http/apiResponse');
const billingService = require('./billing.service');
const discountService = require('./discount.service');
const productService = require('./product.service');
const carrito = require('../payments/payment.carrito');
const { addDays } = require('../../shared/utils/tokens');

const billingController = {
  plans: asyncHandler(async (req, res) => {
    const plans = await billingService.listPlansPara(req.user?.email);
    return ok(res, { plans });
  }),

  balance: asyncHandler(async (req, res) => {
    const balance = await billingService.getBalance(req.user.id);
    return ok(res, { balance });
  }),

  grant: asyncHandler(async (req, res) => {
    const resultado = await billingService.grantPack({
      ...req.body,
      grantedById: req.user.id,
    });
    return created(res, resultado, 'Bolsa de palabras activada.');
  }),

  /** Comprueba un código y devuelve el precio que quedaría. Es público-con-sesión. */
  validateDiscount: asyncHandler(async (req, res) => {
    const plan = await billingService.findPlan(req.body.planCode);
    const discount = await discountService.resolve({ code: req.body.code, plan });
    return ok(res, { discount }, { message: 'Código aplicado.' });
  }),

  /**
   * Comprueba el código de un carrito: si rebaja el total (una sola vez) o un
   * producto concreto, y cuánto.
   */
  validateCartDiscount: asyncHandler(async (req, res) => {
    const resultado = await carrito.validarCodigoDelCarrito(req.body.items, req.body.code);
    return ok(res, resultado, { message: 'Código aplicado.' });
  }),

  createDiscount: asyncHandler(async (req, res) => {
    const { expiraEnDias, ...resto } = req.body;
    const discount = await discountService.create({
      ...resto,
      // Anunciar un código en la página de precios es cosa de la casa: el de un
      // administrador de país nace con su etiqueta y sin publicar.
      ...(req.alcance.dePais && { publico: false, pais: req.alcance.pais }),
      createdById: req.user.id,
      expiresAt: expiraEnDias ? addDays(new Date(), expiraEnDias) : undefined,
    });
    return created(res, { discount }, 'Código de descuento creado.');
  }),

  discounts: asyncHandler(async (req, res) => {
    const discounts = await discountService.list({ pais: req.alcance.filtro });
    return ok(res, { discounts });
  }),

  /**
   * Los códigos que se anuncian en la página de precios.
   *
   * Sin sesión a propósito: el que mira los precios todavía no tiene cuenta, y
   * es justo a quien hay que enseñarle que hay un código. `publicos()` decide
   * qué sale, y sale lo justo.
   */
  promos: asyncHandler(async (_req, res) => {
    return ok(res, { promos: await discountService.publicos() });
  }),

  toggleDiscount: asyncHandler(async (req, res) => {
    // Cada interruptor solo se toca si viene: apagar un código no puede
    // despublicarlo de rebote, ni publicarlo encenderlo.
    await discountService.exigirAlcance(req.params.id, req.alcance);
    const discount = await discountService.setActive(req.params.id, {
      active: typeof req.body.active === 'boolean' ? req.body.active : undefined,
      // Publicarlo en la página de precios no lo decide un administrador de país.
      publico:
        typeof req.body.publico === 'boolean' && !req.alcance.dePais ? req.body.publico : undefined,
    });
    return ok(res, { discount });
  }),

  deleteDiscount: asyncHandler(async (req, res) => {
    await discountService.exigirAlcance(req.params.id, req.alcance);
    const discount = await discountService.remove(req.params.id);
    return ok(res, { discount }, { message: `Código «${discount.code}» borrado.` });
  }),

  recent: asyncHandler(async (_req, res) => {
    const packs = await billingService.listRecentPacks();
    return ok(res, { packs });
  }),

  // ── Grupos de skills ─────────────────────────────────────────────────────
  //
  // Un grupo es un producto vendible: sus capítulos, su precio y su duración.
  // Se administran aquí y no en el módulo de skills porque lo que se crea es
  // un plan; los capítulos solo se cuelgan de él después.

  products: asyncHandler(async (_req, res) => {
    const products = await productService.list();
    return ok(res, { products });
  }),

  createProduct: asyncHandler(async (req, res) => {
    const product = await productService.create(req.body);
    return created(res, { product }, `Grupo «${product.name}» creado.`);
  }),

  updateProduct: asyncHandler(async (req, res) => {
    const product = await productService.update(req.params.code, req.body);
    return ok(res, { product }, { message: 'Grupo actualizado.' });
  }),

  deleteProduct: asyncHandler(async (req, res) => {
    const product = await productService.remove(req.params.code);
    return ok(res, { product }, { message: `Grupo «${product.name}» eliminado.` });
  }),
};

module.exports = billingController;
