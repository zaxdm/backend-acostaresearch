'use strict';

const prisma = require('../../lib/prisma');

const codeSelect = {
  id: true,
  hint: true,
  productCode: true,
  status: true,
  buyerEmail: true,
  note: true,
  // El cobro apuntado: la tabla del panel lo enseña para que se vea el dinero
  // que sigue en el aire mientras el código no se canjea.
  paymentMethod: true,
  paymentRef: true,
  amountCents: true,
  // Solo si hay comprobante guardado: la tabla enseña el enlace para verlo.
  proofMime: true,
  redeemedAt: true,
  expiresAt: true,
  createdAt: true,
  // De qué país es el administrador que lo emitió. Nulo = de la casa.
  pais: true,
};

const licenseSelect = {
  id: true,
  // De quién es. Faltaba, y se notó al mover una licencia de producto: el aviso
  // por correo buscaba al comprador con `id: undefined` y fallaba en silencio,
  // porque ese correo se manda sin esperarlo para que un fallo del SMTP no deje
  // a medias un cambio que en la base ya está hecho. El cambio se aplicaba y el
  // comprador no se enteraba nunca.
  //
  // No es un dato sensible: la licencia solo la ve su dueño o un administrador,
  // y los dos saben ya de quién es.
  userId: true,
  productCode: true,
  tokenHint: true,
  status: true,
  callsTotal: true,
  lastUsedAt: true,
  callsPerDay: true,
  callsPerMonth: true,
  costCentsPerMonth: true,
  callsLimitTotal: true,
  costCentsLimitTotal: true,
  delivery: true,
  revokedAt: true,
  revokedReason: true,
  variasTesis: true,
  expiresAt: true,
  // Si es el conector de AcostaIA atado a una licencia comprada (7-nov-2026).
  acostaiaDeId: true,
  // Tesis en pareja (10-dic-2026): en la del titular, si puede añadir compañero
  // y a quién; en la del compañero, de qué licencia cuelga y de quién es.
  pareja: true,
  parejaCorreo: true,
  parejaCambios: true,
  parejaDeId: true,
  parejaUserId: true,
  createdAt: true,
};

const licenseRepository = {
  codeSelect,
  licenseSelect,

  // ── Códigos de activación ────────────────────────────────────────────────

  createCodes(filas) {
    return prisma.activationCode.createMany({ data: filas });
  },

  /** Incluye ventas antiguas con espacios o mayúsculas; la consulta está parametrizada. */
  findAvailableByEmail(email) {
    return prisma.$queryRaw`
      SELECT * FROM activation_codes
      WHERE status = 'AVAILABLE' AND LOWER(TRIM(buyerEmail)) = ${email}
        AND (expiresAt IS NULL OR expiresAt > ${new Date()})
      ORDER BY createdAt ASC, id ASC
    `;
  },

  findCodeByHash(codeHash) {
    return prisma.activationCode.findUnique({ where: { codeHash } });
  },

  /** Todos, salvo que se pida un límite: el panel suma sus ventas en los ingresos. */
  listCodes({ productCode, status, limit, pais } = {}) {
    return prisma.activationCode.findMany({
      where: {
        ...(productCode && { productCode }),
        ...(status && { status }),
        // `undefined` = todos; `null` = solo los de la casa.
        ...(pais !== undefined && { pais }),
      },
      // `productCode` de la licencia además del del código: son cosas distintas
      // desde que se puede mover una licencia de producto. El del código es lo
      // que se vendió y no cambia nunca; el de la licencia es lo que esa
      // persona tiene hoy. Y el correo de la cuenta que lo canjeó, que no
      // siempre es al que se mandó el código: se canjea con la cuenta que uno
      // tiene, y el correo se puede cambiar después desde la ficha.
      select: {
        ...codeSelect,
        license: { select: { id: true, status: true, productCode: true, user: { select: { email: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },

  voidCode(id) {
    return prisma.activationCode.updateMany({
      where: { id, status: 'AVAILABLE' },
      data: { status: 'VOID' },
    });
  },

  // ── Licencias ────────────────────────────────────────────────────────────

  /**
   * Canjea el código y crea la licencia en una sola transacción.
   *
   * El `updateMany` con `status: 'AVAILABLE'` es el cerrojo: si dos peticiones
   * canjean el mismo código a la vez, solo una lo encuentra disponible. La otra
   * ve cero filas y se va sin licencia, que es justo lo que debe pasar con un
   * código de un solo uso.
   *
   * Si el código traía un cobro apuntado —una venta que se pagó por Western
   * Union, por transferencia o por un Yape que llegó al WhatsApp—, el pago se
   * crea aquí dentro, atado a la licencia. Va en la misma transacción por lo
   * mismo que en `payment.repository.settle`: entregar el acceso y apuntar el
   * dinero son una sola cosa, y partirlas deja el agujero de una venta
   * entregada que no existe en las cuentas.
   */
  /**
   * Canjea un código que NO entrega una licencia del conector.
   *
   * Existe para las membresías de «Preparar documento», que también se venden
   * por código: el comprador paga por WhatsApp, recibe su código y al canjearlo
   * le tienen que quedar sus documentos al mes, no un conector vacío.
   *
   * Lo que se entrega lo escribe quien llama, dentro de la MISMA transacción
   * que marca el código como gastado: si el pack fallara después de marcarlo,
   * el comprador se quedaría sin código y sin membresía. `entregar` devuelve la
   * fila y con qué columna se engancha el pago (`{ docPackId }`), que es lo
   * único que cambia entre una entrega y otra.
   *
   * Devuelve null si otra petición canjeó el mismo código un instante antes,
   * igual que `redeem`.
   */
  redeemCon({ codeId, userId, entregar, pago = null }) {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.activationCode.updateMany({
        where: { id: codeId, status: 'AVAILABLE' },
        data: { status: 'REDEEMED', redeemedById: userId, redeemedAt: new Date() },
      });

      if (count === 0) return null;

      const { fila, enlace } = await entregar(tx);
      if (pago) await tx.payment.create({ data: { ...pago, ...enlace } });

      return fila;
    });
  },

  /**
   * `regalo` (opcional, 17-dic-2026): lo que el producto regala además, como el
   * mes de IA. Corre en la misma transacción y ANTES de crear la licencia, para
   * que pueda mirar si es su primera compra. Lo que devuelva va en `regalo`.
   */
  redeem({ codeId, datosLicencia, pago = null, regalo = null }) {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.activationCode.updateMany({
        where: { id: codeId, status: 'AVAILABLE' },
        data: {
          status: 'REDEEMED',
          redeemedById: datosLicencia.userId,
          redeemedAt: new Date(),
        },
      });

      if (count === 0) return null;

      const regalado = regalo ? await regalo(tx) : null;

      // Se propagan tal cual los topes que vienen del plan; añadir uno nuevo no
      // obliga a tocar esta función.
      const license = await tx.license.create({
        data: { ...datosLicencia, activationCodeId: codeId },
        select: licenseSelect,
      });

      if (pago) await tx.payment.create({ data: { ...pago, licenseId: license.id } });

      return regalado ? { ...license, regalo: regalado } : license;
    });
  },

  /**
   * Licencia sin código de activación de por medio: la compra por la web ya
   * identifica al comprador, así que no tiene sentido darle un código para que
   * se lo canjee a sí mismo.
   */
  create(data, cliente = prisma) {
    return cliente.license.create({ data, select: licenseSelect });
  },

  /**
   * Alarga la vigencia de una licencia que ya existe.
   *
   * Es lo que ocurre al renovar. Se conserva el token —y por tanto la URL que
   * el comprador ya tiene pegada en Claude— porque cambiarlo le obligaría a
   * reinstalar el conector cada trimestre, que es la forma más rápida de que
   * alguien no renueve.
   *
   * Los topes se refrescan con los del plan vigente: quien paga otra vez
   * compra el producto de hoy, no el de hace tres meses.
   *
   * No resucita una licencia revocada: `revokedAt` y su motivo se quedan como
   * están, y quien la elige comprueba antes que no lo esté. Pagar de nuevo no
   * puede ser la forma de deshacer una revocación por uso compartido.
   */
  /**
   * Adelanta la caducidad sin tocar nada más. Lo usa el reembolso de una
   * renovación: se quitan los días que pagó ese cobro y se queda lo anterior.
   */
  acortar(id, expiresAt) {
    return prisma.license.update({ where: { id }, data: { expiresAt }, select: licenseSelect });
  },

  /**
   * Fija la caducidad desde el panel. Borra el aviso de «por caducar» para que,
   * si la fecha nueva cae más lejos, el aviso vuelva a salir a su tiempo.
   */
  setCaducidad(id, expiresAt) {
    return prisma.license.update({
      where: { id },
      data: { expiresAt, expiryWarnedAt: null },
      select: licenseSelect,
    });
  },

  extend(id, { expiresAt, topes, pareja = false }, cliente = prisma) {
    return cliente.license.update({
      where: { id },
      // `pareja` solo se enciende: renovar con un plan individual no le quita
      // el compañero a quien compró la tesis en pareja.
      data: { expiresAt, status: 'ACTIVE', ...topes, ...(pareja && { pareja: true }) },
      select: licenseSelect,
    });
  },

  /**
   * Cambia el producto de una licencia y le copia los topes del plan nuevo.
   *
   * Los topes van juntos y no aparte: una licencia guarda los suyos copiados del
   * plan al emitirla —para que subir el precio no cambie lo que compró alguien
   * el mes pasado—, así que moverla de producto sin traerse los del nuevo la
   * dejaría con el catálogo ampliado y el cupo de antes. Que es la peor mitad.
   *
   * La caducidad NO se toca: cambiar de producto no es renovar, y regalar meses
   * sin querer es un error que solo se descubre cuando ya caducó tarde.
   */
  setVariasTesis(id, variasTesis) {
    return prisma.license.update({ where: { id }, data: { variasTesis }, select: licenseSelect });
  },

  changeProduct(id, { productCode, delivery, topes }) {
    return prisma.license.update({
      where: { id },
      data: { productCode, delivery, ...topes },
      select: licenseSelect,
    });
  },

  /** Lo que hace falta saber antes de borrarla, y para dejarlo en el log. */
  findForRemoval(id) {
    return prisma.license.findUnique({
      where: { id },
      select: {
        id: true,
        productCode: true,
        status: true,
        tokenHint: true,
        callsTotal: true,
        user: { select: { email: true } },
        payments: { select: { id: true, status: true, amountCents: true } },
      },
    });
  },

  /**
   * Borra la licencia de verdad, con su rastro de uso.
   *
   * Lo que cuelga de ella —consultas, contadores, alertas, sesiones— se va
   * solo: son relaciones en cascada. Lo único que hay que soltar a mano es el
   * COBRO, y se suelta en vez de borrarse a propósito: el dinero que entró es
   * un hecho contable que no deja de haber ocurrido porque se limpie el acceso
   * que pagó. El apunte queda huérfano en Movimientos, y ahí se borra aparte
   * si además sobra.
   */
  remove(id) {
    return prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({ where: { licenseId: id }, data: { licenseId: null } });
      await tx.license.delete({ where: { id } });
    });
  },
  /** Licencia por el hash de su token. Es la consulta del camino caliente. */
  findByTokenHash(tokenHash) {
    return prisma.license.findUnique({
      where: { tokenHash },
      select: {
        ...licenseSelect,
        userId: true,
        // Tesis en pareja: la cuenta del compañero también tiene que seguir en pie.
        companero: { select: { status: true } },
        user: {
          select: {
            id: true,
            email: true,
            status: true,
            firstName: true,
            // Para la regla de «una licencia, un tema» (`license.tema`): no se
            // aplica al administrador ni a las licencias que emite AcostaIA.
            role: true,
            acostaiaId: true,
            // Si es un conector de prueba, el enlace del que salió: apagarlo,
            // o que pase su hora de fin, tiene que cortar este token en la
            // llamada siguiente.
            trialLink: {
              select: { id: true, name: true, active: true, createdAt: true, accessMinutes: true },
            },
          },
        },
      },
    });
  },

  listForUser(userId) {
    return prisma.license.findMany({
      // Sin los conectores de AcostaIA atados a una compra: no son otra compra.
      where: { userId, acostaiaDeId: null, parejaDeId: null },
      select: {
        ...licenseSelect,
        counter: {
          select: {
            callsToday: true,
            callsMonth: true,
            costCentsMonth: true,
            dayStamp: true,
            monthStamp: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * Licencia del usuario indicado: impide tocar la de otro por su id. La del
   * compañero de una tesis en pareja es del titular, pero la usa el compañero:
   * es suya para pedir «Nueva URL», y no del titular.
   */
  findOwned(id, userId) {
    return prisma.license.findFirst({
      where: {
        id,
        OR: [
          { userId, parejaDeId: null },
          { parejaUserId: userId, parejaDeId: { not: null } },
        ],
      },
      select: licenseSelect,
    });
  },

  /** Sustituye el token. La URL anterior deja de servir en el acto. */
  replaceToken(id, { tokenHash, tokenHint }) {
    return prisma.license.update({
      where: { id },
      data: { tokenHash, tokenHint },
      select: licenseSelect,
    });
  },

  /**
   * Las licencias de los compradores, para el panel y la revisión.
   *
   * Sin los conectores de prueba: no son clientes, tienen su propia sección, y
   * treinta invitados de un taller enterrarían a los compradores de verdad.
   *
   * Todas, salvo que se pida un límite. Eran las 100 últimas y el panel no
   * encontraba a nadie más antiguo: con 647 licencias, una revocada del 9-sep
   * no salía ni buscándola por su correo.
   */
  listAll({ status, limit, pais } = {}) {
    return prisma.license.findMany({
      where: {
        ...(status && { status }),
        // El país es el del cliente. `undefined` = todos.
        user: { trialLinkId: null, ...(pais !== undefined && { pais }) },
      },
      select: {
        ...licenseSelect,
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            pais: true,
            acostaiaId: true,
          },
        },
        // Tesis en pareja: en la del compañero, quién la usa de verdad.
        companero: { select: { email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },

  findById(id) {
    return prisma.license.findUnique({ where: { id }, select: licenseSelect });
  },

  /**
   * Revoca o reactiva, y lo deja escrito en el historial en la misma operación.
   * `origen` y `adminId` dicen quién fue; ver `LicenseEvent`.
   */
  async setStatus(id, { status, revokedReason, origen = 'ADMIN', adminId = null }) {
    const [licencia] = await prisma.$transaction([
      prisma.license.update({
        where: { id },
        data: {
          status,
          revokedAt: status === 'ACTIVE' ? null : new Date(),
          revokedReason: status === 'ACTIVE' ? null : (revokedReason ?? null),
          // Desde aquí la vigilancia empieza de cero. Ver `license.watch`.
          ...(status === 'ACTIVE' && { reactivatedAt: new Date() }),
        },
        select: licenseSelect,
      }),
      prisma.licenseEvent.create({
        data: {
          licenseId: id,
          tipo: status === 'ACTIVE' ? 'REACTIVADA' : 'REVOCADA',
          origen,
          motivo: status === 'ACTIVE' ? null : (revokedReason ?? null)?.slice(0, 255),
          adminId,
        },
      }),
    ]);
    return licencia;
  },

  /**
   * Lo que hace falta para contar la vida de una licencia: sus cobros, lo que
   * vio el detector y cada revocación y reactivación.
   */
  historial(id) {
    return Promise.all([
      prisma.payment.findMany({
        where: { licenseId: id, status: 'PAID' },
        select: {
          provider: true,
          amountCents: true,
          currency: true,
          paidAt: true,
          createdAt: true,
          plan: { select: { name: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.licenseAlert.findMany({
        where: { licenseId: id },
        select: { kind: true, level: true, action: true, detalle: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.licenseEvent.findMany({
        where: { licenseId: id },
        select: { tipo: true, origen: true, motivo: true, adminId: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.license.findUnique({
        where: { id },
        select: {
          createdAt: true,
          revokedAt: true,
          revokedReason: true,
          activationCode: { select: { id: true } },
        },
      }),
    ]);
  },

  // ── Uso ──────────────────────────────────────────────────────────────────

  /**
   * Registra la llamada y actualiza los contadores de la licencia.
   *
   * Dos herramientas que terminan a la vez tocan la misma fila de `license`, y
   * MySQL a veces aborta una por bloqueo mutuo y Prisma da P2034 (22-dic-2026).
   * La transacción entera no se aplicó, así que repetirla es seguro.
   */
  async recordUsage(datos) {
    for (let intento = 1; ; intento += 1) {
      try {
        return await this.registrarUsoUnaVez(datos);
      } catch (error) {
        if (error?.code !== 'P2034' || intento >= 3) throw error;
        await new Promise((listo) => setTimeout(listo, 50 * intento));
      }
    }
  },

  registrarUsoUnaVez({
    licenseId,
    tool,
    promptHash,
    sessionId,
    ok = true,
    durationMs,
    kind = 'NORMAL',
    inputTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    costCents = 0,
  }) {
    return prisma.$transaction([
      prisma.licenseUsage.create({
        data: {
          licenseId,
          tool,
          promptHash,
          sessionId,
          ok,
          durationMs,
          kind,
          inputTokens,
          outputTokens,
          cachedTokens,
          costCents,
        },
      }),
      prisma.license.update({
        where: { id: licenseId },
        data: { callsTotal: { increment: 1 }, lastUsedAt: new Date() },
      }),
    ]);
  },

  usagesSince(licenseId, desde) {
    return prisma.licenseUsage.findMany({
      where: { licenseId, createdAt: { gte: desde } },
      select: { createdAt: true, promptHash: true, sessionId: true, tool: true },
      orderBy: { createdAt: 'asc' },
    });
  },

  countUsagesBetween(licenseId, desde, hasta) {
    return prisma.licenseUsage.count({
      where: { licenseId, createdAt: { gte: desde, lt: hasta } },
    });
  },

  recentUsages(licenseId, { limit = 50 } = {}) {
    return prisma.licenseUsage.findMany({
      where: { licenseId },
      select: { id: true, tool: true, sessionId: true, ok: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },
};

module.exports = licenseRepository;
