'use strict';

const prisma = require('../../lib/prisma');
const logger = require('../../config/logger');
const { NotFoundError, ConflictError } = require('../../shared/errors/AppError');
const { normalizar: correosEnPrueba } = require('./plan.visibilidad');

/**
 * Grupos de skills.
 *
 * Un grupo es un producto vendible: un conjunto de capítulos con su precio, su
 * duración y sus topes de uso. «Método de tesis» es uno; «humanizar texto»
 * puede ser otro, con otro precio y otros capítulos dentro.
 *
 * NO es un concepto nuevo en la base de datos: un grupo ES un `Plan` de tipo
 * LICENSE. Se hace así porque un grupo tiene que tener precio, caducidad y
 * poder venderse, que es exactamente lo que ya sabe hacer un plan. Inventar
 * una tabla aparte habría obligado a duplicar el precio en dos sitios, y dos
 * sitios con el mismo precio acaban siempre diciendo cosas distintas.
 *
 * El `productCode` es la bisagra: lo lleva el plan, lo lleva cada licencia
 * emitida y lo lleva cada skill. El conector cruza los tres.
 */

const grupoSelect = {
  id: true,
  code: true,
  productCode: true,
  name: true,
  description: true,
  priceCents: true,
  priceUsdCents: true,
  listPriceCents: true,
  currency: true,
  durationDays: true,
  active: true,
  sortOrder: true,
  mcpCallsPerDay: true,
  mcpCallsPerMonth: true,
  mcpCostCentsPerMonth: true,
  mcpCallsTotal: true,
  mcpCostCentsTotal: true,
  mcpDelivery: true,
  soloPara: true,
  incluyeEpicuro: true,
  renuevaCon: true,
  pareja: true,
};

/**
 * El precio anterior que se va a guardar, ya comprobado.
 *
 * Solo se guarda si de verdad es una rebaja: un «antes» igual o menor que lo
 * que se cobra hoy no tacha nada, tacha una mentira. En ese caso se guarda
 * nulo, que es como se dice «este producto no está de oferta».
 *
 * `null` explícito es quitar la oferta; `undefined` es no tocarla.
 */
/**
 * Los planes de IA nombrados (`incluyeEpicuro`, `renuevaCon`) tienen que existir
 * y ser de Epicuro: un código mal escrito dejaría la oferta cobrando sin
 * entregar la IA (10-nov-2026).
 */
async function comprobarPlanesDeIa(datos) {
  for (const campo of ['incluyeEpicuro', 'renuevaCon']) {
    if (!datos[campo]) continue;
    const ia = await prisma.plan.findUnique({ where: { code: datos[campo] }, select: { kind: true } });
    if (ia?.kind !== 'EPICURO') {
      throw new ConflictError(`«${datos[campo]}» no es un plan de IA (Epicuro).`);
    }
  }
}

function precioAnterior(valor, precioVigente) {
  if (valor === undefined) return undefined;
  if (valor === null) return null;
  return valor > precioVigente ? valor : null;
}

/**
 * Cuántos capítulos tiene cada grupo, para enseñarlo en el panel.
 *
 * La suma de las columnas puede pasar del total de capítulos que hay, y no es
 * un error: un capítulo compartido cuenta en cada grupo donde está.
 */
async function contarSkills(grupos) {
  const conteo = await prisma.skillGroup.groupBy({
    by: ['productCode'],
    _count: { _all: true },
  });

  const porGrupo = new Map(conteo.map((fila) => [fila.productCode, fila._count._all]));
  return grupos.map((grupo) => ({ ...grupo, skills: porGrupo.get(grupo.productCode) ?? 0 }));
}

const productService = {
  /** Todos los grupos, activos o no: el panel necesita ver los retirados. */
  async list() {
    const grupos = await prisma.plan.findMany({
      where: { kind: 'LICENSE' },
      select: grupoSelect,
      orderBy: { sortOrder: 'asc' },
    });

    return contarSkills(grupos);
  },

  /**
   * Crea un grupo.
   *
   * El `code` del plan y su `productCode` se mantienen iguales a propósito:
   * son dos campos porque el modelo permite varios planes del mismo producto
   * —por ejemplo, un precio de lanzamiento— pero mientras eso no exista,
   * tenerlos distintos solo sería una fuente de despistes.
   */
  async create(datos) {
    const code = datos.code.trim().toUpperCase();

    const existente = await prisma.plan.findUnique({ where: { code }, select: { id: true } });
    if (existente) {
      throw new ConflictError(`Ya hay un grupo con el código «${code}».`);
    }
    await comprobarPlanesDeIa(datos);

    const ultimo = await prisma.plan.findFirst({
      where: { kind: 'LICENSE' },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    });

    const grupo = await prisma.plan.create({
      data: {
        code,
        productCode: code,
        kind: 'LICENSE',
        name: datos.name.trim(),
        description: datos.description?.trim() || null,
        priceCents: datos.priceCents,
        priceUsdCents: datos.priceUsdCents ?? null,
        listPriceCents: precioAnterior(datos.listPriceCents ?? null, datos.priceCents),
        currency: 'PEN',
        durationDays: datos.durationDays,
        active: datos.active ?? true,
        // Con correos, el grupo está en prueba: activo solo para ellos.
        soloPara: correosEnPrueba(datos.soloPara),
        incluyeEpicuro: datos.incluyeEpicuro ?? null,
        renuevaCon: datos.renuevaCon ?? null,
        sortOrder: (ultimo?.sortOrder ?? 0) + 1,
        // Un plan de licencia no reparte palabras: eso es de las bolsas del
        // humanizador. La columna es obligatoria, así que va a cero.
        words: 0,
        mcpDelivery: datos.mcpDelivery ?? 'INSTRUCTIONS',
        mcpCallsPerDay: datos.mcpCallsPerDay ?? 200,
        mcpCallsPerMonth: 0,
        mcpCostCentsPerMonth: 0,
        mcpCallsTotal: 0,
        mcpCostCentsTotal: 0,
      },
      select: grupoSelect,
    });

    logger.info({ code: grupo.code, precio: grupo.priceCents }, 'Grupo creado desde el panel');
    return { ...grupo, skills: 0 };
  },

  /**
   * Edita un grupo.
   *
   * El código no se toca nunca: es la referencia que llevan las licencias ya
   * emitidas y las skills que cuelgan de él. Cambiarlo dejaría a los
   * compradores actuales apuntando a un producto que ya no existe.
   */
  async update(code, cambios) {
    const existente = await prisma.plan.findFirst({
      where: { code, kind: 'LICENSE' },
      select: { id: true, code: true, productCode: true, priceCents: true, listPriceCents: true },
    });
    if (!existente) throw new NotFoundError('Ese grupo no existe.');

    await comprobarPlanesDeIa(cambios);

    // El «antes» se revisa en cada edición, no solo cuando llega uno nuevo:
    // subir el precio sin tocarlo dejaría guardada una oferta al revés, con el
    // tachado por debajo de lo que se cobra.
    const vigente = cambios.priceCents ?? existente.priceCents;
    const anterior = precioAnterior(
      cambios.listPriceCents === undefined ? existente.listPriceCents : cambios.listPriceCents,
      vigente,
    );

    const grupo = await prisma.plan.update({
      where: { id: existente.id },
      data: {
        ...(cambios.name === undefined ? {} : { name: cambios.name.trim() }),
        ...(cambios.description === undefined
          ? {}
          : { description: cambios.description?.trim() || null }),
        ...(cambios.priceCents === undefined ? {} : { priceCents: cambios.priceCents }),
        ...(cambios.priceUsdCents === undefined ? {} : { priceUsdCents: cambios.priceUsdCents }),
        // Contra el precio que VA A QUEDAR, no contra el que había: bajar el
        // precio y poner el «antes» en la misma edición es justo lo que se hace
        // al montar una oferta.
        listPriceCents: anterior,
        ...(cambios.durationDays === undefined ? {} : { durationDays: cambios.durationDays }),
        ...(cambios.active === undefined ? {} : { active: cambios.active }),
        ...(cambios.mcpCallsPerDay === undefined ? {} : { mcpCallsPerDay: cambios.mcpCallsPerDay }),
        // Vaciar la lista es sacarlo de la prueba y ponerlo a la venta.
        ...(cambios.soloPara === undefined ? {} : { soloPara: correosEnPrueba(cambios.soloPara) }),
        ...(cambios.incluyeEpicuro === undefined ? {} : { incluyeEpicuro: cambios.incluyeEpicuro }),
        ...(cambios.renuevaCon === undefined ? {} : { renuevaCon: cambios.renuevaCon }),
      },
      select: grupoSelect,
    });

    logger.info({ code: grupo.code }, 'Grupo actualizado desde el panel');
    const [conConteo] = await contarSkills([grupo]);
    return conConteo;
  },

  /**
   * Retira un grupo del catálogo.
   *
   * No se borra: hay licencias emitidas que apuntan a él y capítulos que
   * cuelgan de su código. Borrar la fila dejaría a esos compradores con una
   * licencia hacia un producto inexistente. Desactivar lo saca de la venta y
   * deja intacto lo ya vendido, que es lo que se quiere de verdad.
   */
  async retire(code) {
    return productService.update(code, { active: false });
  },

  /**
   * Borra un grupo de verdad, y solo si no ha dejado rastro.
   *
   * Existe para deshacer un grupo creado por error —un código mal escrito, una
   * prueba— y para nada más. En cuanto algo apunta a él, borrarlo haría daño:
   *
   *   · Una licencia emitida quedaría apuntando a un producto inexistente, y su
   *     dueño perdería el acceso sin haber hecho nada.
   *   · Un capítulo colgado de ese código dejaría de servirse.
   *   · Un pago cobrado perdería la referencia de qué se vendió, que es
   *     justo lo que hay que poder demostrar meses después.
   *
   * Por eso se comprueba antes y se niega con un motivo concreto: el
   * administrador tiene que saber QUÉ lo impide, no leer un «no se puede».
   * Cuando algo lo bloquea, lo que quiere de verdad es «Retirar», que lo saca
   * de la venta sin tocar lo ya vendido.
   */
  async remove(code) {
    const grupo = await prisma.plan.findFirst({
      where: { code, kind: 'LICENSE' },
      select: { id: true, code: true, productCode: true, name: true },
    });
    if (!grupo) throw new NotFoundError('Ese grupo no existe.');

    const [licencias, capitulos, pagos, bolsas] = await Promise.all([
      prisma.license.count({ where: { productCode: grupo.productCode } }),
      prisma.skillGroup.count({ where: { productCode: grupo.productCode } }),
      prisma.payment.count({ where: { planId: grupo.id } }),
      prisma.wordPack.count({ where: { planId: grupo.id } }),
    ]);

    const motivos = [];
    if (licencias > 0) motivos.push(`${licencias} licencia${licencias === 1 ? '' : 's'} emitida${licencias === 1 ? '' : 's'}`);
    if (pagos > 0) motivos.push(`${pagos} pago${pagos === 1 ? '' : 's'} registrado${pagos === 1 ? '' : 's'}`);
    if (capitulos > 0) motivos.push(`${capitulos} capítulo${capitulos === 1 ? '' : 's'}`);
    if (bolsas > 0) motivos.push(`${bolsas} bolsa${bolsas === 1 ? '' : 's'} de palabras`);

    if (motivos.length > 0) {
      throw new ConflictError(
        `No se puede borrar «${grupo.name}»: tiene ${motivos.join(', ')}. ` +
          'Usa «Retirar» para sacarlo de la venta sin tocar lo ya vendido.',
      );
    }

    await prisma.plan.delete({ where: { id: grupo.id } });
    logger.warn({ code: grupo.code, nombre: grupo.name }, 'Grupo borrado desde el panel');

    return { code: grupo.code, name: grupo.name };
  },
};

module.exports = productService;
// Se exporta aparte para poder probarla sin base de datos: decide qué precio
// se tacha en la tarjeta de venta y equivocarla anuncia rebajas falsas.
module.exports.precioAnterior = precioAnterior;
