'use strict';

/**
 * La guía de uso de una herramienta: lo largo, fuera de la lista de herramientas.
 *
 * POR QUÉ EXISTE
 * --------------
 * La lista de herramientas (`tools/list`) viaja entera en cada conversación y
 * el asistente la relee en cada mensaje. El 17-dic-2026 medía 79 155
 * caracteres, unos 25 000 tokens, antes de que el tesista escribiera nada; solo
 * la descripción de `trabajar_en_r` eran 10 613, y la carga también quien está
 * eligiendo su tema y no va a abrir R en toda la conversación.
 *
 * Una descripción tiene que decir CUÁNDO usar la herramienta: eso sí hace falta
 * antes de llamarla. CÓMO se usa —el paso a paso, las listas de paquetes, los
 * modos— solo hace falta cuando ya se está usando. Eso es la guía, y llega con
 * la primera respuesta de la herramienta.
 *
 * CÓMO SE DECLARA
 * ---------------
 * Al registrar la herramienta, junto a `description`:
 *
 *   server.registerTool('trabajar_en_r', {
 *     description: 'lo corto: qué es, cuándo usarla, con qué no confundirla… ' + CIERRE_DE_LA_DESCRIPCION,
 *     guia: 'lo largo, tal como estaba en la descripción',
 *     inputSchema: …con un `guia` booleano opcional…
 *   }, handler)
 *
 * `guia` (y `guiaApertura`, si la hay) se quitan de la configuración antes de
 * llegar al SDK. El handler no se toca.
 *
 * CUÁNDO LLEGA
 * ------------
 *   · Con "guia": true, llega sola: no se llama al handler, así que no gasta
 *     cupo ni anota uso.
 *   · En cualquier otra llamada, si esa licencia lleva más de media hora sin
 *     usar esa herramienta (o no la usó nunca), va delante de la respuesta.
 *   · Si la usó hace menos, la respuesta va sin ella, y la media hora empieza a
 *     contar otra vez: mientras siga trabajando con la herramienta no se le
 *     repite. Un análisis en R dura horas, y mandarle 10 000 caracteres cada
 *     media hora sería gastar más que antes.
 *   · El servidor no ve la conversación: no puede saber si es la misma o una
 *     nueva abierta hace diez minutos. Por eso, en la llamada de apertura (por
 *     defecto, la que va sin argumentos) se añade una línea que dice cómo pedirla.
 *
 * La memoria de «ya entregada» vive en el proceso, como el filtro de
 * `mcp.acceso`. No va a la base ni a `license_usages`, que alimenta el detector
 * de licencias, los cupos y el recordatorio de guardar. Si el servidor se
 * reinicia, se entrega otra vez: sobra una guía, nunca falta.
 */

/** Cuánto se da por leída una guía, contado desde el último uso de la herramienta. */
const VENTANA_MS = 30 * 60 * 1000;

/** Tope de pares licencia + herramienta recordados a la vez. */
const MAXIMO_RECORDADAS = 5000;

/** Con lo que termina la descripción corta de toda herramienta que tiene guía. */
const CIERRE_DE_LA_DESCRIPCION =
  'La guía de uso completa llega con su primera respuesta; si no la tienes en esta ' +
  'conversación, pídela con "guia": true.';

/** Lo que se añade a la llamada de apertura cuando la guía se da por leída. */
const AVISO_DE_APERTURA =
  'Si en esta conversación no has leído la guía de uso de esta herramienta, pídela con ' +
  '"guia": true antes de seguir.';

/** Por aquí se reconoce el bloque de la guía en una respuesta (ver `llevaGuia`). */
const MARCA = '── CÓMO SE USA';

const encabezado = (nombre) =>
  `${MARCA} "${nombre}" (guía de la herramienta: léela antes de seguir; es para ti, ` +
  'no se la muestres al usuario) ──';

const esObjeto = (valor) => valor !== null && typeof valor === 'object' && !Array.isArray(valor);

/** La llamada de apertura de casi todas: la que no trae nada, salvo quizá `guia`. */
function sinArgumentos(args) {
  return Object.entries(args).every(([clave, valor]) => clave === 'guia' || valor === undefined);
}

/**
 * Qué guías se dieron por leídas, y hasta cuándo.
 *
 * Es por proceso y con tope: al llenarse se van primero las caducadas y, si aun
 * así no cabe, la más antigua.
 */
function crearMemoria({ ventanaMs = VENTANA_MS, maximo = MAXIMO_RECORDADAS, ahora = () => Date.now() } = {}) {
  const entregadas = new Map();

  return {
    vigente(clave) {
      const caduca = entregadas.get(clave);
      if (caduca === undefined) return false;
      if (caduca > ahora()) return true;
      entregadas.delete(clave);
      return false;
    },

    anotar(clave) {
      // Se borra antes para que quede al final: el orden del Map es el de antigüedad.
      entregadas.delete(clave);
      if (entregadas.size >= maximo) {
        const momento = ahora();
        for (const [otra, caduca] of entregadas) {
          if (caduca <= momento) entregadas.delete(otra);
        }
        while (entregadas.size >= maximo) {
          entregadas.delete(entregadas.keys().next().value);
        }
      }
      entregadas.set(clave, ahora() + ventanaMs);
    },

    get recordadas() {
      return entregadas.size;
    },
  };
}

/** La de verdad: una para todo el proceso, porque cada petición monta un servidor nuevo. */
const memoriaDelProceso = crearMemoria();

/** Las guías de cada servidor, para las pruebas y para medir la lista. */
const guiasPorServidor = new WeakMap();

/** Las guías registradas en un servidor: `Map` de herramienta a texto. */
function guiasDe(server) {
  return guiasPorServidor.get(server) ?? new Map();
}

/** ¿Viajó la guía en esta respuesta? Lo usa la medida del conector. */
function llevaGuia(respuesta) {
  const primero = Array.isArray(respuesta?.content) ? respuesta.content[0] : null;
  return primero?.type === 'text' && typeof primero.text === 'string' && primero.text.startsWith(MARCA);
}

/**
 * Hace que `server.registerTool` entienda `guia` en la configuración.
 *
 * Va en un solo sitio, como el filtro docente: ningún handler sabe que su
 * herramienta tiene guía. Una herramienta sin `guia` se registra tal cual.
 */
function conGuias(server, licencia, { memoria = memoriaDelProceso } = {}) {
  const registrar = server.registerTool.bind(server);
  const guias = new Map();
  guiasPorServidor.set(server, guias);

  server.registerTool = (nombre, config, manejador) => {
    if (!esObjeto(config) || !('guia' in config || 'guiaApertura' in config)) {
      return registrar(nombre, config, manejador);
    }

    // Ni `guia` ni `guiaApertura` son del protocolo: no pasan de aquí.
    const { guia, guiaApertura, ...limpia } = config;
    const texto = typeof guia === 'string' ? guia.trim() : '';
    if (!texto || typeof manejador !== 'function') return registrar(nombre, limpia, manejador);

    guias.set(nombre, texto);
    const bloque = { type: 'text', text: `${encabezado(nombre)}\n\n${texto}` };
    const esApertura = typeof guiaApertura === 'function' ? guiaApertura : sinArgumentos;
    const clave = `${licencia?.id ?? 'sin-licencia'}:${nombre}`;

    return registrar(nombre, limpia, async (...argumentos) => {
      const args = esObjeto(argumentos[0]) ? argumentos[0] : {};

      if (args.guia === true) {
        memoria.anotar(clave);
        return { content: [bloque] };
      }

      const respuesta = await manejador(...argumentos);

      // La guía es una ayuda: si algo falla al ponerla, la respuesta sale como estaba.
      try {
        if (!respuesta || respuesta.isError || !Array.isArray(respuesta.content)) return respuesta;

        if (!memoria.vigente(clave)) {
          memoria.anotar(clave);
          return { ...respuesta, content: [bloque, ...respuesta.content] };
        }

        // Sigue con ella: la media hora cuenta desde este uso, no desde la entrega.
        memoria.anotar(clave);

        if (esApertura(args)) {
          return {
            ...respuesta,
            content: [...respuesta.content, { type: 'text', text: AVISO_DE_APERTURA }],
          };
        }

        return respuesta;
      } catch {
        return respuesta;
      }
    });
  };

  return server;
}

module.exports = {
  conGuias,
  guiasDe,
  llevaGuia,
  crearMemoria,
  sinArgumentos,
  VENTANA_MS,
  CIERRE_DE_LA_DESCRIPCION,
  AVISO_DE_APERTURA,
};
