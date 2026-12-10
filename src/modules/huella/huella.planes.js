'use strict';

const prisma = require('../../lib/prisma');

/**
 * El plan de Huella IA «20 al día» (10-dic-2026): S/20 por 30 días, que sube
 * el tope de Huella de 5 a 20 análisis al día (y la bandeja a 20 reportes).
 *
 * Gemelo de `acostaia.planes`: una fila por cuenta (`huella_planes`). Comprar
 * o renovar suma los días del plan a lo que le quede. El tope diario sale de
 * `words` del plan (20 en HUELLA_20), que es el número que entrega, igual que
 * las palabras de una bolsa: así se cambia desde /admin sin tocar código.
 *
 * Huella no consulta esta tabla: el backend pone el tope en el enlace firmado
 * con que se entra (ver `huella.service`).
 */

const DIA_MS = 24 * 60 * 60 * 1000;
/** Si el plan no dice cuántos, los del producto: 20 al día. */
const TOPE_POR_DEFECTO = 20;

const esPlanDeHuella = (plan) => plan?.kind === 'HUELLA';

const topeDelPlan = (plan) => (plan?.words > 0 ? plan.words : TOPE_POR_DEFECTO);

/** Lo que ven la web y Huella: el tope y hasta cuándo, o null si no tiene o ya venció. */
function vista(fila, ahora = new Date()) {
  if (!fila || new Date(fila.expiresAt) <= ahora) return null;
  return { planCode: fila.planCode, topeDiario: fila.topeDiario, expiresAt: fila.expiresAt };
}

const huellaPlanes = {
  esPlanDeHuella,
  topeDelPlan,

  /**
   * Entrega el plan comprado, DENTRO de la transacción del cobro (ver
   * `payment.delivery`) o del canje del código. El cerrojo contra entregas
   * dobles es el de quien llama (`settle`, `redeemCon`).
   */
  async entregar({ userId, plan }, tx) {
    const ahora = new Date();
    const actual = await tx.huellaPlan.findUnique({ where: { userId } });
    const vigente = Boolean(actual) && new Date(actual.expiresAt) > ahora;
    const desde = vigente ? new Date(actual.expiresAt) : ahora;
    const expiresAt = new Date(desde.getTime() + plan.durationDays * DIA_MS);
    const datos = { planCode: plan.code, topeDiario: topeDelPlan(plan), expiresAt };

    const fila = actual
      ? await tx.huellaPlan.update({
          where: { userId },
          // Si ya había vencido, el plan empieza de nuevo hoy.
          data: { ...datos, ...(!vigente && { activatedAt: ahora }) },
        })
      : await tx.huellaPlan.create({ data: { userId, ...datos } });
    return { ...fila, renovada: vigente };
  },

  /** El de una cuenta, vigente, o null. */
  async deUsuario(userId) {
    return vista(await prisma.huellaPlan.findUnique({ where: { userId } }));
  },

  /**
   * Un cobro devuelto (reembolso o contracargo): se le restan los días de ese
   * plan. Si con eso ya no le queda nada, vence ahora.
   */
  async descontar({ userId, dias }) {
    const fila = await prisma.huellaPlan.findUnique({ where: { userId } });
    const ahora = new Date();
    if (!fila || new Date(fila.expiresAt) <= ahora) return 'ya_revocada';
    const nueva = new Date(new Date(fila.expiresAt).getTime() - dias * DIA_MS);
    await prisma.huellaPlan.update({ where: { userId }, data: { expiresAt: nueva > ahora ? nueva : ahora } });
    return nueva > ahora ? 'acortada' : 'revocada';
  },

  /**
   * Los planes que vencen en los próximos `dias` días y de cuya fecha todavía
   * no se avisó, con el correo de su dueño. Ver `huella.avisos`.
   */
  porVencer({ dias = 3, ahora = new Date() } = {}) {
    return prisma.huellaPlan.findMany({
      where: { expiresAt: { gt: ahora, lte: new Date(ahora.getTime() + dias * DIA_MS) } },
      include: { user: { select: { email: true, firstName: true } } },
    });
  },

  /**
   * Apunta que ya se avisó de ESTA fecha. Condicional: si entre tanto renovó
   * (otra `expiresAt`), no se marca y el aviso de la fecha nueva saldrá a su hora.
   */
  async marcarAvisado(fila) {
    const { count } = await prisma.huellaPlan.updateMany({
      where: { id: fila.id, expiresAt: fila.expiresAt },
      data: { avisoVenceDe: fila.expiresAt },
    });
    return count > 0;
  },
};

module.exports = huellaPlanes;
