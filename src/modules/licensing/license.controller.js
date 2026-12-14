'use strict';

const asyncHandler = require('../../shared/http/asyncHandler');
const { ok, created, noContent } = require('../../shared/http/apiResponse');
const { addDays } = require('../../shared/utils/tokens');
const licenseService = require('./license.service');
const userService = require('../users/user.service');
const { ValidationError } = require('../../shared/errors/AppError');
const { ROLES } = require('../../config/constants');
const { revisarCorreos } = require('../../shared/utils/correo');

const licenseController = {
  /** Solo ADMIN. Los códigos en claro se devuelven aquí y nunca más. */
  generate: asyncHandler(async (req, res) => {
    const { expiraEnDias, importe, ...resto } = req.body;

    const resultado = await licenseService.generateCodes({
      ...resto,
      createdById: req.user.id,
      // Desde el panel no se le vende a nadie lo que ya tiene (7-dic-2026).
      revisarRepetidos: true,
      // Los de un administrador de país nacen con su etiqueta; los del dueño, sin ella.
      pais: req.alcance.dePais ? req.alcance.pais : null,
      expiresAt: expiraEnDias ? addDays(new Date(), expiraEnDias) : undefined,
      // El panel pide soles porque es lo que el administrador tiene delante; la
      // base de datos guarda céntimos, como todo el resto del dinero.
      amountCents: importe === undefined ? undefined : Math.round(importe * 100),
    });

    return created(
      res,
      resultado,
      'Accesos guardados por correo. Revisa el resultado de cada comprador.',
    );
  }),

  /**
   * Solo ADMIN. Revisa correos antes de generar: forma, erratas y si el dominio
   * recibe correo. Es lo que usa el panel para avisar mientras se escribe; al
   * generar se vuelve a mirar igual.
   */
  checkEmails: asyncHandler(async (req, res) => {
    const revisiones = await revisarCorreos(req.body.emails);
    return ok(res, { revisiones });
  }),

  subirComprobante: asyncHandler(async (req, res) => {
    // `express.raw` deja un Buffer vacío cuando el tipo no encaja; se comprueba
    // aquí para responder «falta la imagen» en vez de fallar más adentro.
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new ValidationError(
        [{ field: 'imagen', message: 'Adjunta una imagen PNG, JPG o WEBP.' }],
        'No llegó ninguna imagen.',
      );
    }

    await licenseService.exigirAlcanceDelCodigo(req.params.id, req.alcance);
    const guardado = await licenseService.adjuntarComprobante(req.params.id, req.body);
    return ok(res, { proof: guardado }, { message: 'Comprobante guardado.' });
  }),

  /**
   * Devuelve la imagen tal cual, no un JSON con la imagen dentro.
   *
   * Se sirve por la API y no como archivo estático porque hay que comprobar la
   * sesión: un comprobante lleva el nombre y el importe de una venta.
   */
  verComprobante: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcanceDelCodigo(req.params.id, req.alcance);
    const { buffer, mime } = await licenseService.comprobanteDe(req.params.id);

    res.set('Content-Type', mime ?? 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=300');
    return res.send(buffer);
  }),

  codes: asyncHandler(async (req, res) => {
    const codes = await licenseService.listCodes(req.query, req.alcance);
    return ok(res, { codes });
  }),

  voidCode: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcanceDelCodigo(req.params.id, req.alcance);
    await licenseService.voidCode(req.params.id);
    return noContent(res);
  }),

  /** Borrar de verdad. Anular es lo otro, y sigue estando. */
  deleteCode: asyncHandler(async (req, res) => {
    await licenseService.deleteCode(req.params.id);
    return noContent(res);
  }),

  /** El comprador canjea su código estando dentro de su cuenta. */
  redeem: asyncHandler(async (req, res) => {
    const resultado = await licenseService.redeemCode({
      userId: req.user.id,
      code: req.body.code,
    });

    // Un código no siempre vende una licencia del conector: también se venden
    // así las membresías de «Preparar documento», y a esas no hay ninguna URL
    // que pegar en Claude.
    if (resultado.membresia) {
      return created(
        res,
        resultado,
        resultado.renovada
          ? 'Membresía renovada. Sigue preparando tus documentos.'
          : 'Membresía activada. Ya puedes preparar tus documentos.',
      );
    }

    if (resultado.renovada) {
      return created(res, resultado, 'Acceso renovado. Tu conector de siempre sigue funcionando.');
    }

    return created(res, resultado, 'Licencia activada. Pega la URL en Claude para empezar.');
  }),

  /** Vuelve a generar la URL del conector. La anterior deja de servir. */
  rotate: asyncHandler(async (req, res) => {
    const resultado = await licenseService.rotate({
      licenseId: req.params.id,
      userId: req.user.id,
    });
    return ok(res, resultado, {
      message: 'URL nueva generada. La anterior ya no funciona: actualízala en Claude.',
    });
  }),

  /** Tesis en pareja: el titular añade o cambia a su compañero. */
  anadirCompanero: asyncHandler(async (req, res) => {
    const pareja = await licenseService.anadirCompanero({
      licenseId: req.params.id,
      userId: req.user.id,
      email: req.body.email,
    });
    return ok(res, { pareja }, {
      message: pareja?.companero
        ? 'Listo: tu compañero ya tiene su acceso. Le avisamos por correo.'
        : 'Listo: le mandamos un correo. Su acceso se activa en cuanto cree su cuenta con ese correo.',
    });
  }),

  mine: asyncHandler(async (req, res) => {
    // El administrador no compra su propio producto: se le emite aquí, la
    // primera vez que abre el panel, gratis y sin caducidad. Va en esta lectura
    // y no en un botón porque así también lo alcanza el día que se añada una
    // ruta nueva al catálogo, sin que él tenga que acordarse de nada.
    if (req.user.role === ROLES.ADMIN) {
      // Con el correo: un producto en prueba solo se emite a quien está en su lista.
      await licenseService.ensureForAdmin(req.user.id, req.user.email);
    }

    // El progreso viaja con las licencias y no en su propia ruta: el panel las
    // pide juntas y siempre a la vez, así que partirlo en dos serían dos viajes
    // para pintar una sola pantalla.
    const [licenses, progreso] = await Promise.all([
      licenseService.listForUser(req.user.id),
      licenseService.progresoDeArranque(req.user.id),
    ]);

    return ok(res, { licenses, progreso });
  }),

  list: asyncHandler(async (req, res) => {
    const licenses = await licenseService.listAll(req.query, req.alcance);
    return ok(res, { licenses });
  }),

  inspect: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcance(req.params.id, req.alcance);
    const ficha = await licenseService.inspect(req.params.id);
    return ok(res, ficha);
  }),

  /** Alertas abiertas de todas las licencias: la bandeja del administrador. */
  alerts: asyncHandler(async (req, res) => {
    const alerts = await licenseService.openAlerts(req.alcance);
    return ok(res, { alerts });
  }),

  /** Repaso de todas las licencias activas en busca de patrones raros. */
  review: asyncHandler(async (_req, res) => {
    const hallazgos = await licenseService.review();
    return ok(res, { hallazgos });
  }),

  revoke: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcance(req.params.id, req.alcance);
    const license = await licenseService.revoke(req.params.id, req.body.reason, req.user.id);
    return ok(res, { license }, { message: 'Licencia revocada.' });
  }),

  reactivate: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcance(req.params.id, req.alcance);
    const license = await licenseService.reactivate(req.params.id, req.user.id);
    return ok(res, { license }, { message: 'Licencia reactivada.' });
  }),

  /**
   * Mueve la licencia a otro producto y avisa al comprador por correo.
   *
   * El mensaje nombra los dos productos porque quien lo hace suele estar
   * moviendo varias licencias seguidas, y «Licencia actualizada» a secas no
   * deja ver si se equivocó de fila.
   */
  changeProduct: asyncHandler(async (req, res) => {
    const { license, anterior } = await licenseService.changeProduct({
      id: req.params.id,
      productCode: req.body.productCode,
      byId: req.user.id,
    });

    return ok(
      res,
      { license },
      { message: `Licencia movida de ${anterior} a ${license.productCode}. Le avisamos por correo.` },
    );
  }),

  variasTesis: asyncHandler(async (req, res) => {
    const license = await licenseService.setVariasTesis({
      id: req.params.id,
      activar: req.body.activar,
      byId: req.user.id,
    });

    return ok(
      res,
      { license },
      {
        message: license.variasTesis
          ? 'Listo: ya puede abrir varias tesis de este método desde su perfil.'
          : 'Permiso quitado: ya no puede abrir más tesis. Las que tenga se conservan.',
      },
    );
  }),

  pareja: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcance(req.params.id, req.alcance);
    const pareja = await licenseService.setPareja({ id: req.params.id, activar: req.body.activar });
    return ok(res, { pareja }, {
      message: req.body.activar
        ? 'Listo: ya puede añadir a su compañero desde «Mis compras».'
        : 'Tesis en pareja quitada: el acceso del compañero quedó cortado.',
    });
  }),

  companeroAdmin: asyncHandler(async (req, res) => {
    await licenseService.exigirAlcance(req.params.id, req.alcance);
    const pareja = await licenseService.anadirCompanero({
      licenseId: req.params.id,
      email: req.body.email,
      esAdmin: true,
    });
    return ok(res, { pareja }, {
      message: pareja?.companero
        ? 'Compañero puesto. Le avisamos por correo.'
        : 'Invitación enviada: su acceso se activa cuando cree su cuenta con ese correo.',
    });
  }),

  duracion: asyncHandler(async (req, res) => {
    const license = await licenseService.setDuracion({
      id: req.params.id,
      dias: req.body.dias,
      byId: req.user.id,
    });

    const fecha = license.expiresAt
      ? new Date(license.expiresAt).toLocaleDateString('es-PE', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'America/Lima',
        })
      : null;

    return ok(
      res,
      { license },
      {
        message: fecha
          ? `Listo: ahora vence el ${fecha}. Su URL no cambia.`
          : 'Listo: ahora no caduca. Su URL no cambia.',
      },
    );
  }),

  cambiarCorreo: asyncHandler(async (req, res) => {
    const { anterior, email } = await userService.cambiarCorreoPorAdmin({
      userId: await licenseService.duenoDe(req.params.id),
      email: req.body.email,
      adminId: req.user.id,
    });

    return ok(
      res,
      { email, anterior },
      {
        message:
          anterior === email
            ? 'Ese ya era su correo: no cambió nada.'
            : `Listo: ahora entra con ${email}. Le avisamos en los dos correos.`,
      },
    );
  }),

  /** Borrado de verdad. Para limpiar pruebas; a un cliente se le revoca. */
  eliminar: asyncHandler(async (req, res) => {
    await licenseService.eliminar({ id: req.params.id, adminId: req.user.id });
    return noContent(res);
  }),
};

module.exports = licenseController;
