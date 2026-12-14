'use strict';

const crypto = require('node:crypto');
const env = require('../../config/env');
const logger = require('../../config/logger');
const {
  ERROR_CODES,
  VERIFICATION_CODE_LENGTH,
  MAX_VERIFICATION_ATTEMPTS,
} = require('../../config/constants');
const userRepository = require('../users/user.repository');
const tokenRepository = require('./token.repository');
const pendingRepository = require('./pendingRegistration.repository');
const googleVerifier = require('./google.verifier');
const billingService = require('../billing/billing.service');
const licenseService = require('../licensing/license.service');
const { sendMail } = require('../../lib/mailer');
const { emailVerificationCode, passwordResetCode } = require('../../lib/emailTemplates');
const prisma = require('../../lib/prisma');
const { hashPassword, verifyPassword, fakeVerify } = require('../../shared/utils/password');
const {
  signAccessToken,
  generateOpaqueToken,
  generateNumericCode,
  hashToken,
  safeCompareHex,
  addDays,
  addMinutes,
} = require('../../shared/utils/tokens');
const {
  AppError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
} = require('../../shared/errors/AppError');

/** Emite un refresh token nuevo y devuelve el valor en claro (solo aquí existe). */
async function issueRefreshToken({ userId, familyId, context, sessionVersion = 0 }) {
  const token = generateOpaqueToken();
  const expiresAt = addDays(new Date(), env.JWT_REFRESH_TTL_DAYS);

  const data = {
    tokenHash: hashToken(token),
    familyId: familyId ?? crypto.randomUUID(),
    sessionVersion,
    userId,
    expiresAt,
    ip: context?.ip ?? null,
    userAgent: context?.userAgent ?? null,
  };

  return { token, expiresAt, data };
}

/** Genera el código, lo guarda hasheado en el alta pendiente y lo envía. */
async function sendCode(pending, { firstName }) {
  const code = generateNumericCode(VERIFICATION_CODE_LENGTH);
  const expiresAt = addMinutes(new Date(), env.EMAIL_VERIFICATION_TTL_MINUTES);

  await pendingRepository.refreshCode(pending.id, { codeHash: hashToken(code), expiresAt });

  const mail = emailVerificationCode({
    firstName,
    code,
    expiresInMinutes: env.EMAIL_VERIFICATION_TTL_MINUTES,
  });

  await sendMail({ to: pending.email, ...mail });
}

/** Mensaje único para código erróneo, inexistente o de otra cuenta. */
function codigoInvalido(intentosRestantes) {
  const sufijo =
    intentosRestantes > 0
      ? ` Te ${intentosRestantes === 1 ? 'queda' : 'quedan'} ${intentosRestantes} ` +
        `${intentosRestantes === 1 ? 'intento' : 'intentos'}.`
      : '';
  return new AppError(`El código no es válido o ya caducó.${sufijo}`, {
    statusCode: 400,
    code: ERROR_CODES.INVALID_VERIFICATION_CODE,
    details: intentosRestantes > 0 ? { remainingAttempts: intentosRestantes } : undefined,
  });
}

/** Distinto de `PASSWORD` (el cambio desde el perfil): uno no pisa al otro. */
const RECUPERAR_CLAVE = 'RESET';

const authService = {
  /**
   * Registro: NO crea el usuario. Guarda los datos como alta pendiente y envía
   * el código. La cuenta nace en verifyEmail, al acertar el código, de modo que
   * la tabla de usuarios solo contiene correos verificados.
   */
  async register({ firstName, lastName, email, password }) {
    // La cuenta que abrió una compra en Hotmart sí se puede registrar: es la
    // forma de ponerle contraseña. El código al correo prueba que es suya.
    const existing = await userRepository.findByEmail(email);
    if (existing && !(await userRepository.findPorReclamar(email))) {
      throw new ConflictError(
        'Ya existe una cuenta con ese correo.',
        ERROR_CODES.EMAIL_ALREADY_REGISTERED,
      );
    }

    // Repetir el registro con un correo aún sin verificar sobrescribe el intento
    // anterior: mientras no se confirme, ese correo no está reservado por nadie.
    // Es seguro porque verifyEmail pide, además del código, la contraseña de
    // este intento: quien sobrescriba el de otro no consigue que su cuenta nazca.
    const pending = await pendingRepository.upsert({
      email,
      firstName,
      lastName,
      passwordHash: await hashPassword(password),
      codeHash: '',
      expiresAt: new Date(),
    });

    // El alta pendiente queda guardada aunque el correo falle, así el usuario
    // puede pedir el código otra vez sin rellenar el formulario de nuevo.
    let emailSent = true;
    try {
      await sendCode(pending, { firstName });
    } catch (error) {
      emailSent = false;
      logger.error({ err: error, email }, 'No se pudo enviar el código de verificación');
    }

    return { email, emailSent };
  },

  async login({ email, password }, context) {
    const user = await userRepository.findByEmailWithSecret(email);

    if (!user) {
      // Mismo coste que una verificación real: no se filtra si el correo existe.
      await fakeVerify(password);
      throw new UnauthorizedError(
        'Correo o contraseña incorrectos.',
        ERROR_CODES.INVALID_CREDENTIALS,
      );
    }

    // Cuenta creada con Google: no hay contraseña contra la que comparar.
    //
    // Decirlo revela que ese correo existe, y hasta aquí el flujo evitaba
    // filtrarlo. Se acepta a conciencia: la alternativa es responder «contraseña
    // incorrecta» a alguien que nunca tuvo una, y dejarlo probando indefinidamente
    // con su propia cuenta delante.
    if (!user.passwordHash && !user.googleId) {
      // La cuenta que abrió una compra en Hotmart: todavía no tiene contraseña.
      throw new UnauthorizedError(
        'Tu cuenta se creó con tu compra y aún no tiene contraseña. Pulsa «Crear cuenta» ' +
          'con este mismo correo para ponerle una, o entra con Google.',
        ERROR_CODES.INVALID_CREDENTIALS,
      );
    }

    if (!user.passwordHash) {
      throw new UnauthorizedError(
        'Esta cuenta entra con Google. Usa el botón «Continuar con Google».',
        ERROR_CODES.INVALID_CREDENTIALS,
      );
    }

    const valid = await verifyPassword(user.passwordHash, password);
    if (!valid) {
      throw new UnauthorizedError(
        'Correo o contraseña incorrectos.',
        ERROR_CODES.INVALID_CREDENTIALS,
      );
    }

    if (user.status === 'SUSPENDED') {
      throw new ForbiddenError('Tu cuenta está suspendida.', ERROR_CODES.ACCOUNT_SUSPENDED);
    }

    // Red de seguridad: un usuario creado a mano sin verificar tampoco entra.
    if (!user.emailVerifiedAt) {
      throw new ForbiddenError(
        'Debes confirmar tu correo antes de iniciar sesión.',
        ERROR_CODES.EMAIL_NOT_VERIFIED,
      );
    }

    const { token, expiresAt, data } = await issueRefreshToken({ userId: user.id, context, sessionVersion: user.sessionVersion ?? 0 });
    await tokenRepository.createRefreshToken(data);

    const publicUser = await userRepository.update(user.id, { lastLoginAt: new Date() });

    return {
      user: publicUser,
      accessToken: signAccessToken({ userId: user.id, role: user.role, email: user.email, sessionVersion: user.sessionVersion ?? 0 }),
      refreshToken: token,
      refreshExpiresAt: expiresAt,
    };
  },

  /**
   * Rota el refresh token. Si llega uno ya revocado se asume robo de sesión
   * y se revoca la familia entera, obligando a iniciar sesión de nuevo.
   */
  async refresh(rawToken, context) {
    if (!rawToken) {
      throw new UnauthorizedError('No hay sesión activa.', ERROR_CODES.INVALID_TOKEN);
    }

    const stored = await tokenRepository.findRefreshByHash(hashToken(rawToken));
    if (!stored) {
      throw new UnauthorizedError('Sesión inválida.', ERROR_CODES.INVALID_TOKEN);
    }

    if (stored.revokedAt) {
      await tokenRepository.revokeFamily(stored.familyId);
      logger.warn(
        { userId: stored.userId, familyId: stored.familyId },
        'Reutilización de refresh token: familia revocada',
      );
      throw new UnauthorizedError('Sesión inválida.', ERROR_CODES.INVALID_TOKEN);
    }

    if (stored.expiresAt <= new Date()) {
      throw new UnauthorizedError('La sesión expiró.', ERROR_CODES.TOKEN_EXPIRED);
    }

    if (stored.user.status !== 'ACTIVE') {
      await tokenRepository.revokeAllForUser(stored.userId);
      throw new ForbiddenError('La cuenta no está activa.', ERROR_CODES.ACCOUNT_SUSPENDED);
    }

    if ((stored.sessionVersion ?? 0) !== (stored.user.sessionVersion ?? 0)) {
      await tokenRepository.revokeAllForUser(stored.userId);
      throw new UnauthorizedError('La sesión fue invalidada. Inicia sesión de nuevo.', ERROR_CODES.INVALID_TOKEN);
    }

    const { token, expiresAt, data } = await issueRefreshToken({
      userId: stored.userId,
      familyId: stored.familyId,
      sessionVersion: stored.user.sessionVersion ?? 0,
      context,
    });
    await tokenRepository.rotate(stored.id, data);

    return {
      accessToken: signAccessToken({
        userId: stored.user.id,
        role: stored.user.role,
        sessionVersion: stored.user.sessionVersion ?? 0,
        email: stored.user.email,
      }),
      refreshToken: token,
      refreshExpiresAt: expiresAt,
    };
  },

  /** Cierra la sesión actual. Es idempotente: un token desconocido no es error. */
  async logout(rawToken) {
    if (!rawToken) return;

    const stored = await tokenRepository.findRefreshByHash(hashToken(rawToken));
    if (stored && !stored.revokedAt) {
      await tokenRepository.revokeFamily(stored.familyId);
    }
  },

  /** Cierra todas las sesiones del usuario en todos sus dispositivos. */
  async logoutAll(userId) {
    await tokenRepository.revokeAllForUser(userId);
  },

  /**
   * Aquí nace la cuenta. Exigir el correo además del código impide barrer el
   * espacio de 6 dígitos contra cualquier alta: hay que acertar el código de un
   * correo concreto, y cada código muere a los 5 fallos.
   */
  async verifyEmail({ email, code, password }) {
    const pending = await pendingRepository.findByEmail(email);

    if (!pending) {
      // Puede que ya se verificara: repetir el formulario no debe dar error.
      // Pero sin devolver la cuenta: aquí no se ha comprobado ningún código, y
      // devolverla le daba el nombre y el rol de cualquiera a quien supiera su
      // correo. La web solo necesita saber que salió bien.
      const user = await userRepository.findByEmail(email);
      if (user) return null;
      throw codigoInvalido(0);
    }

    if (pending.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      throw new AppError('Demasiados intentos fallidos. Pide un código nuevo.', {
        statusCode: 429,
        code: ERROR_CODES.TOO_MANY_ATTEMPTS,
      });
    }

    if (pending.expiresAt <= new Date()) {
      throw new AppError('El código caducó. Pide uno nuevo.', {
        statusCode: 400,
        code: ERROR_CODES.TOKEN_EXPIRED,
      });
    }

    if (!safeCompareHex(pending.codeHash, hashToken(code))) {
      const actualizado = await pendingRepository.registerFailedAttempt(
        pending.id,
        MAX_VERIFICATION_ATTEMPTS,
      );
      const restantes = MAX_VERIFICATION_ATTEMPTS - actualizado.attempts;

      if (actualizado.agotado || restantes <= 0) {
        logger.warn({ email }, 'Código de verificación agotado por intentos fallidos');
        throw new AppError('Demasiados intentos fallidos. Pide un código nuevo.', {
          statusCode: 429,
          code: ERROR_CODES.TOO_MANY_ATTEMPTS,
        });
      }

      throw codigoInvalido(restantes);
    }

    /**
     * El código solo prueba que quien escribe lee ese buzón. Como registrarse
     * otra vez con un correo sin confirmar sobrescribe la contraseña, alguien
     * podía registrar el correo de otro justo detrás de él: la víctima tecleaba
     * el código que le llegaba y la cuenta nacía con la contraseña del otro.
     * Pidiendo aquí la contraseña del alta, esa cuenta no llega a nacer.
     */
    if (!(await verifyPassword(pending.passwordHash, password ?? ''))) {
      await pendingRepository.registerFailedAttempt(pending.id);
      throw new AppError(
        'Esa no es la contraseña con la que se registró este correo. Si estás seguro de ' +
          'haberla escrito bien, vuelve a registrarte y usa el código nuevo que te llegue.',
        { statusCode: 400, code: ERROR_CODES.REGISTRATION_PASSWORD_MISMATCH },
      );
    }

    const datosUsuario = {
      email: pending.email,
      passwordHash: pending.passwordHash,
      firstName: pending.firstName,
      lastName: pending.lastName,
      emailVerifiedAt: new Date(),
    };

    // Si compró en Hotmart antes de registrarse, la cuenta ya existe con lo
    // comprado dentro: se completa esa en vez de crear otra.
    const porReclamar = await userRepository.findPorReclamar(pending.email);
    const user = porReclamar
      ? await pendingRepository.claimUser(
          pending.id,
          porReclamar.id,
          datosUsuario,
          userRepository.publicSelect,
        )
      : await pendingRepository.promoteToUser(pending.id, datosUsuario, userRepository.publicSelect);

    // Prueba gratuita del humanizador. Si falla, la cuenta ya está creada y no
    // debe romperse el alta por esto: el admin siempre puede activarla a mano.
    try {
      await billingService.grantTrial(user.id);
    } catch (error) {
      logger.error({ err: error, userId: user.id }, 'No se pudo activar la prueba gratuita');
    }

    logger.info({ userId: user.id, email: user.email }, 'Cuenta creada tras verificar el código');
    return user;
  },

  /**
   * Entra —o se da de alta— con una cuenta de Google.
   *
   * Es una sola operación para las dos cosas a propósito. En la pantalla no hay
   * un botón de «registrarme con Google» y otro de «entrar con Google» que
   * hagan cosas distintas: nadie recuerda con cuál se dio de alta, y obligarle
   * a acertar solo produce el error «ya existe una cuenta con ese correo» ante
   * alguien que está mirando su propia cuenta.
   *
   * Tres caminos:
   *   · Ya entró antes con Google  → se identifica por `googleId`.
   *   · Tiene cuenta con contraseña → se enlaza. Es seguro porque Google
   *     afirma que el correo está verificado, y eso ya se comprobó.
   *   · No existe                   → se crea, ya verificada: pedirle un código
   *     al correo que Google acaba de confirmar sería teatro.
   */
  async loginWithGoogle(idToken, context) {
    const identidad = await googleVerifier.verificar(idToken);

    let user = await userRepository.findByGoogleId(identidad.googleId);
    let creada = false;

    if (!user) {
      const porCorreo = await userRepository.findByEmailWithSecret(identidad.email);

      if (porCorreo) {
        user = await userRepository.update(porCorreo.id, {
          googleId: identidad.googleId,
          // Quien llega por Google trae el correo confirmado por Google. Si la
          // cuenta se había quedado a medias, esto la termina de abrir.
          emailVerifiedAt: porCorreo.emailVerifiedAt ?? new Date(),
        });
        if (!porCorreo.emailVerifiedAt) await require('../licensing/activar-pendientes')(user);
        logger.info({ userId: user.id }, 'Cuenta existente enlazada con Google');
      } else {
        user = await userRepository.create({
          email: identidad.email,
          firstName: identidad.firstName,
          lastName: identidad.lastName,
          googleId: identidad.googleId,
          emailVerifiedAt: new Date(),
        });
        creada = true;

        // Misma prueba gratuita que en el alta con contraseña. Si falla, la
        // cuenta ya existe y no debe romperse el acceso por esto.
        try {
          await billingService.grantTrial(user.id);
        } catch (error) {
          logger.error({ err: error, userId: user.id }, 'No se pudo activar la prueba gratuita');
        }

        logger.info({ userId: user.id, email: user.email }, 'Cuenta creada con Google');
      }
    }

    // La suspensión se comprueba DESPUÉS de resolver la cuenta: da igual por
    // qué puerta entre, un suspendido no pasa.
    if (user.status === 'SUSPENDED') {
      throw new ForbiddenError('Tu cuenta está suspendida.', ERROR_CODES.ACCOUNT_SUSPENDED);
    }

    const { token, expiresAt, data } = await issueRefreshToken({ userId: user.id, context, sessionVersion: user.sessionVersion ?? 0 });
    await tokenRepository.createRefreshToken(data);

    const publicUser = await userRepository.update(user.id, { lastLoginAt: new Date() });

    return {
      user: publicUser,
      creada,
      accessToken: signAccessToken({ userId: user.id, role: user.role, email: user.email, sessionVersion: user.sessionVersion ?? 0 }),
      refreshToken: token,
      refreshExpiresAt: expiresAt,
    };
  },

  /**
   * La página del botón «Activar mi acceso» (26-oct): qué entrega el código, a
   * qué correo se mandó y si ese correo ya tiene cuenta. Quien la consulta tiene
   * el código, que solo viaja en ese correo; por eso puede saber si su propio
   * correo está registrado.
   */
  async verActivacion(codigo) {
    const vista = await licenseService.vistaDelCodigo(codigo);
    const existente = vista.email ? await userRepository.findByEmail(vista.email) : null;
    const porReclamar = existente ? await userRepository.findPorReclamar(vista.email) : null;

    return { ...vista, tieneCuenta: Boolean(existente && !porReclamar) };
  },

  /**
   * Activar desde el botón del correo con una cuenta nueva, en un solo paso.
   *
   * El botón llega al correo al que se mandó el código, y el código solo viaja
   * en ese correo: tenerlo prueba lo mismo que el código de 6 cifras del alta.
   * Por eso la cuenta nace ya verificada y con el correo del código, que aquí
   * no se puede cambiar. Quien quiera otro correo va por el registro normal.
   *
   * Orden: comprobar el código, crear la cuenta, canjear y abrir la sesión. Si
   * el canje falla después de crear la cuenta (otro lo canjeó un instante
   * antes), la cuenta queda creada y se puede entrar con ella.
   */
  async activarConCodigo({ codigo, firstName, lastName, password }, context) {
    const vista = await licenseService.vistaDelCodigo(codigo);

    if (!vista.email) {
      throw new AppError(
        'Este código no lleva correo. Créate una cuenta y canjéalo en la página de precios.',
        { statusCode: 400, code: ERROR_CODES.LICENSE_CODE_INVALID },
      );
    }

    const existente = await userRepository.findByEmail(vista.email);
    const porReclamar = existente ? await userRepository.findPorReclamar(vista.email) : null;
    if (existente && !porReclamar) {
      throw new ConflictError(
        'Ya tienes una cuenta con este correo. Entra con ella para activar tu acceso.',
        ERROR_CODES.EMAIL_ALREADY_REGISTERED,
      );
    }

    const datosUsuario = {
      firstName,
      lastName,
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    };

    // La cuenta que abrió una compra en Hotmart se completa en vez de crear otra.
    const user = porReclamar
      ? await userRepository.update(porReclamar.id, datosUsuario)
      : await userRepository.create({ email: vista.email, ...datosUsuario }, { activarCompras: false });

    // Un registro a medias con este correo ya no sirve: la cuenta existe.
    await prisma.pendingRegistration.deleteMany({ where: { email: vista.email } });

    try {
      await billingService.grantTrial(user.id);
    } catch (error) {
      logger.error({ err: error, userId: user.id }, 'No se pudo activar la prueba gratuita');
    }

    logger.info({ userId: user.id, email: user.email }, 'Cuenta creada desde el botón del código');

    const canje = await licenseService.redeemCode({ userId: user.id, code: codigo });
    // El enlace antiguo elige su venta; no se consume otra del mismo producto.
    await require('../licensing/activar-pendientes')(user, { excluirProductos: [vista.productCode] });

    const { token, expiresAt, data } = await issueRefreshToken({
      userId: user.id,
      context,
      sessionVersion: user.sessionVersion ?? 0,
    });
    await tokenRepository.createRefreshToken(data);

    const publicUser = await userRepository.update(user.id, { lastLoginAt: new Date() });

    return {
      user: publicUser,
      canje,
      accessToken: signAccessToken({
        userId: user.id,
        role: user.role,
        email: user.email,
        sessionVersion: user.sessionVersion ?? 0,
      }),
      refreshToken: token,
      refreshExpiresAt: expiresAt,
    };
  },

  /**
   * Reenvía el código del alta pendiente. Responde siempre igual, exista o no,
   * para no permitir enumerar correos registrados.
   */
  async resendVerification(email) {
    const pending = await pendingRepository.findByEmail(email);
    if (!pending) return;

    await sendCode(pending, { firstName: pending.firstName });
  },

  /**
   * «Olvidé mi contraseña»: manda un código al correo de la cuenta.
   *
   * Responde igual exista o no el correo, para no permitir enumerar cuentas. Una
   * cuenta suspendida o a medias no recibe nada.
   */
  async requestPasswordReset(email) {
    const user = await userRepository.findByEmail(email);
    if (!user || user.status === 'SUSPENDED' || !user.emailVerifiedAt) return;

    const code = generateNumericCode(VERIFICATION_CODE_LENGTH);
    const expiresAt = addMinutes(new Date(), env.EMAIL_VERIFICATION_TTL_MINUTES);
    const datos = { codeHash: hashToken(code), expiresAt, attempts: 0 };

    await prisma.accountCode.upsert({
      where: { userId_purpose: { userId: user.id, purpose: RECUPERAR_CLAVE } },
      update: datos,
      create: { userId: user.id, purpose: RECUPERAR_CLAVE, ...datos },
    });

    const mail = passwordResetCode({
      firstName: user.firstName,
      code,
      expiresInMinutes: env.EMAIL_VERIFICATION_TTL_MINUTES,
    });
    await sendMail({ to: user.email, ...mail });
    logger.info({ userId: user.id }, 'Código para recuperar la contraseña enviado');
  },

  /**
   * Pone la contraseña nueva si el código es el que se envió.
   *
   * Cierra TODAS las sesiones: quien olvidó la contraseña puede tenerla abierta
   * en un sitio que ya no controla. Una cuenta de Google queda con contraseña
   * propia además de Google, igual que con el cambio desde el perfil.
   */
  async resetPassword({ email, code, newPassword }) {
    const user = await userRepository.findByEmail(email);
    const guardado = user
      ? await prisma.accountCode.findUnique({
          where: { userId_purpose: { userId: user.id, purpose: RECUPERAR_CLAVE } },
        })
      : null;

    if (!user || !guardado || user.status === 'SUSPENDED') throw codigoInvalido(0);

    if (guardado.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      throw new AppError('Demasiados intentos fallidos. Pide un código nuevo.', {
        statusCode: 429,
        code: ERROR_CODES.TOO_MANY_ATTEMPTS,
      });
    }

    if (guardado.expiresAt <= new Date()) {
      throw new AppError('El código caducó. Pide uno nuevo.', {
        statusCode: 400,
        code: ERROR_CODES.TOKEN_EXPIRED,
      });
    }

    if (!safeCompareHex(guardado.codeHash, hashToken(code))) {
      const actualizado = await prisma.accountCode.update({
        where: { id: guardado.id },
        data: { attempts: { increment: 1 } },
      });
      const restantes = MAX_VERIFICATION_ATTEMPTS - actualizado.attempts;

      if (restantes <= 0) {
        logger.warn({ userId: user.id }, 'Código de recuperación agotado por intentos fallidos');
        throw new AppError('Demasiados intentos fallidos. Pide un código nuevo.', {
          statusCode: 429,
          code: ERROR_CODES.TOO_MANY_ATTEMPTS,
        });
      }

      throw codigoInvalido(restantes);
    }

    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(newPassword) },
      }),
      prisma.accountCode.delete({ where: { id: guardado.id } }),
    ]);

    const { count } = await tokenRepository.revokeAllForUser(user.id);
    logger.warn({ userId: user.id, sesionesCerradas: count }, 'Contraseña recuperada con código');
  },
};

module.exports = authService;
