'use strict';

const { Router } = require('express');
const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validate = require('../../middlewares/validate');
const { authLimiter } = require('../../middlewares/rateLimit');
const { ROLES } = require('../../config/constants');
const env = require('../../config/env');
const {
  generateCodesSchema,
  checkEmailsSchema,
  redeemSchema,
  revokeSchema,
  changeProductSchema,
  variasTesisSchema,
  companeroSchema,
  parejaSchema,
  duracionSchema,
  cambiarCorreoSchema,
  idParamSchema,
  listQuerySchema,
} = require('./license.schema');
const licenseController = require('./license.controller');

const router = Router();

// Todo el módulo exige sesión: una licencia siempre pertenece a una cuenta.
router.use(authenticate);

// ── Comprador ──────────────────────────────────────────────────────────────
// El canje se limita por ráfagas: un código son 12 caracteres y sin freno se
// podría barrer el espacio a fuerza bruta.
router.post('/redeem', authLimiter, validate({ body: redeemSchema }), licenseController.redeem);
router.get('/mine', licenseController.mine);
router.post(
  '/mine/:id/rotate',
  validate({ params: idParamSchema }),
  licenseController.rotate,
);
// Tesis en pareja (10-dic-2026): el titular añade o cambia a su compañero.
router.post(
  '/mine/:id/companero',
  authLimiter,
  validate({ params: idParamSchema, body: companeroSchema }),
  licenseController.anadirCompanero,
);

// ── Administración ─────────────────────────────────────────────────────────
router.use(authorize(ROLES.ADMIN));

router.post('/codes', validate({ body: generateCodesSchema }), licenseController.generate);
router.post(
  '/codes/check-emails',
  validate({ body: checkEmailsSchema }),
  licenseController.checkEmails,
);

/**
 * El comprobante de una venta cobrada fuera de la web.
 *
 * Va en su propia petición, con el cuerpo crudo, por lo mismo que el de Yape: el
 * resto de la API está limitada a 100 KB —lo correcto para JSON y demasiado poco
 * para la foto de una pantalla— y ese techo se abre solo aquí y solo para
 * imágenes. El `type` acota qué se parsea, pero no se le cree: el formato real
 * lo comprueba `proof.storage` leyendo los primeros bytes.
 */
router.post(
  '/codes/:id/proof',
  express.raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: env.PROOF_MAX_BYTES }),
  validate({ params: idParamSchema }),
  licenseController.subirComprobante,
);
router.get(
  '/codes/:id/proof',
  validate({ params: idParamSchema }),
  licenseController.verComprobante,
);
router.get('/codes', validate({ query: listQuerySchema }), licenseController.codes);
router.delete('/codes/:id', validate({ params: idParamSchema }), licenseController.voidCode);

// Anular deja la fila; esto la borra. Van en rutas distintas a propósito: son
// dos decisiones distintas y ninguna debería colarse por descuido en la otra.
router.delete(
  '/codes/:id/permanent',
  validate({ params: idParamSchema }),
  licenseController.deleteCode,
);

router.get('/', validate({ query: listQuerySchema }), licenseController.list);
router.get('/review', licenseController.review);
router.get('/alerts', licenseController.alerts);
router.get('/:id', validate({ params: idParamSchema }), licenseController.inspect);
router.post(
  '/:id/revoke',
  validate({ params: idParamSchema, body: revokeSchema }),
  licenseController.revoke,
);
// Mover de producto NO cambia la URL del conector: el token cuelga de la
// licencia y la licencia sigue siendo la misma. Por eso es un cambio y no una
// reemisión, y por eso al comprador no hay que pedirle nada.
router.post(
  '/:id/product',
  validate({ params: idParamSchema, body: changeProductSchema }),
  licenseController.changeProduct,
);

// Que pueda abrir más de una tesis de su método desde el perfil. Tampoco toca
// la URL: solo le enciende (o apaga) el botón «Nueva tesis».
router.post(
  '/:id/varias-tesis',
  validate({ params: idParamSchema, body: variasTesisSchema }),
  licenseController.variasTesis,
);

// Tesis en pareja: encenderla en una licencia (a quien pagó la diferencia) o
// apagarla, y poner o cambiar al compañero sin gastar el cambio del titular.
router.post(
  '/:id/pareja',
  validate({ params: idParamSchema, body: parejaSchema }),
  licenseController.pareja,
);
router.post(
  '/:id/companero',
  validate({ params: idParamSchema, body: companeroSchema }),
  licenseController.companeroAdmin,
);

// Cuánto dura el acceso, en días desde el canje. Para los plazos pactados
// después de vender: ampliar a quien se le prometió más o recortar un error.
router.post(
  '/:id/duracion',
  validate({ params: idParamSchema, body: duracionSchema }),
  licenseController.duracion,
);

// Cambiar el correo de la cuenta dueña de la licencia: con el que entra y al que
// le llegan los códigos. Cuelga de la licencia porque es lo que tiene la ficha
// del acceso; lo que cambia es la cuenta, no la licencia, y la URL sigue igual.
router.post(
  '/:id/email',
  validate({ params: idParamSchema, body: cambiarCorreoSchema }),
  licenseController.cambiarCorreo,
);

router.post(
  '/:id/reactivate',
  validate({ params: idParamSchema }),
  licenseController.reactivate,
);

// Borrar es irreversible y se lleva por delante el rastro de uso. Va después
// de revocar y reactivar porque ese es el orden en que se usan: primero se
// corta el acceso, y solo se borra lo que además sobra.
router.delete('/:id', validate({ params: idParamSchema }), licenseController.eliminar);

module.exports = router;
