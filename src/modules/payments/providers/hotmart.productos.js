'use strict';

/**
 * Qué producto de Hotmart vende cada plan.
 *
 * En Hotmart cada plan es un producto propio, de pago único, con su precio fijo
 * y su página de pago. Aquí se enlazan los dos lados:
 *
 *   productId   el «ID» que Hotmart enseña bajo el nombre del producto. Es lo
 *               que trae el webhook (`data.product.id`) y lo que decide qué
 *               plan se entrega.
 *   checkout    el código del «link de pago» (`pay.hotmart.com/<checkout>`).
 *   offer       la clave de su oferta (el `off` del «Código del widget»). Con ella
 *               la página de pago se pinta DENTRO de la web en modo «elements»,
 *               que avisa de su alto (10-dic-2026). Sacadas de la página de pago
 *               de cada producto; sin ella, la web usa el enlace normal.
 *
 * Un plan que no está aquí no se puede pagar con Hotmart: la pasarela no se
 * ofrece para él. Añadir uno es sumar su línea con los dos datos de Hotmart.
 *
 * El precio NO va aquí: lo fija Hotmart y no se puede cambiar después de crear
 * el producto. La fila del pago guarda el que Hotmart dice que cobró.
 */
const PRODUCTOS = Object.freeze({
  METODO_DE_TESIS_HUMANIZADOR: { productId: 8674715, checkout: 'S107921285K', offer: 'rpxpqrj9' },
  ARTICULO_SCIENTIFICOS: { productId: 8674925, checkout: 'S107921644U', offer: 'nxklzccj' },
  ARTICULOS_REVIEW: { productId: 8674979, checkout: 'X107921736P', offer: 'v97da88y' },
  TSP_SUFICIENCIA_PROFESIONAL: { productId: 8675039, checkout: 'H107921854B', offer: 'qn3c2bpn' },
  HUMANIZADOR_ACADEMICO: { productId: 8675102, checkout: 'X107921968I', offer: '3bpmmu2u' },
  // Añadidos el 8-oct-2026. El código del plan de Informes es el que tiene en
  // producción, aunque diga «PRUEBA».
  INFORME_PRUEBA01: { productId: 8690462, checkout: 'F107951946A', offer: '2tuv7118' },
  PREPARAR_MENSUAL: { productId: 8690476, checkout: 'N107951965N', offer: '02u8auq8' },
  PREPARAR_TRIMESTRAL: { productId: 8690506, checkout: 'M107952016E', offer: 'ep7mkyx8' },
  // Planes de Epicuro.ai (10-nov-2026): 30 días, se entregan en `acostaia.planes`.
  EPICURO_ESTANDAR: { productId: 8930471, checkout: 'N108417774Q', offer: 'tv564mm6' },
  EPICURO_POWER: { productId: 8930564, checkout: 'B108417968U', offer: 'p5m6nv40' },
  // Huella IA · 20 al día (10-dic-2026). En Hotmart cuesta S/22 (S/20 en la web):
  // cubre su comisión. La web lo dice en la pestaña «Otro país» de /huella/pagar.
  HUELLA_20: { productId: 9213507, checkout: 'Q108892576T', offer: 'dm3o93gx' },
  // Tesis en pareja (10-dic-2026). S/200 en Hotmart, igual que en la web.
  TESIS_PAREJA: { productId: 9217866, checkout: 'T108898315R', offer: 'v4ygxmh8' },
});

/**
 * El producto de Hotmart de un plan, o null si ese plan no se puede pagar
 * allí desde la web: sin el código del link de pago no hay adónde llevarlo.
 */
function productoDelPlan(planCode) {
  const producto = PRODUCTOS[planCode];
  return producto?.checkout ? producto : null;
}

/** El plan que vende un producto de Hotmart, por el ID que trae el webhook. */
function planDelProducto(productId) {
  const id = Number(productId);
  const encontrado = Object.entries(PRODUCTOS).find(([, producto]) => producto.productId === id);
  return encontrado ? encontrado[0] : null;
}

module.exports = { PRODUCTOS, productoDelPlan, planDelProducto };
