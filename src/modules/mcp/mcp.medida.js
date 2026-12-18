'use strict';

const logger = require('../../config/logger');
const { llevaGuia } = require('./mcp.guias');

/**
 * Cuánto pesa cada respuesta del conector.
 *
 * POR QUÉ EXISTE
 * --------------
 * Lo que el conector devuelve se queda en la conversación del tesista y su
 * asistente lo relee en cada mensaje: es su consumo, no el nuestro, y hasta el
 * 17-dic-2026 no se anotaba en ningún sitio. `license_usages` dice qué
 * herramienta se llamó y cuánto tardó, no cuánto texto salió. Sin ese número,
 * adelgazar el conector es adivinar.
 *
 * Aquí se escribe una línea de registro por llamada, con los largos y nada del
 * contenido. No va a la base: `license_usages` alimenta el detector de
 * licencias y los cupos, y una columna nueva es una migración. Las líneas se
 * suman con `scripts/medir-conector.js`.
 *
 *   entrada   lo que escribió el asistente para llamar (los argumentos)
 *   salida    el texto que se le devolvió
 *   imagenes  los bloques que no son texto (los gráficos de R)
 *
 * Medir no puede romper ni cambiar una respuesta: el cálculo va aparte y, si
 * falla, la respuesta sale igual.
 */

/** Por este campo se reconocen las líneas en el registro. */
const MEDIDA = 'conector';

/** Caracteres por token, a ojo, en español. Sirve para comparar, no para facturar. */
const CARACTERES_POR_TOKEN = 3.3;

/** Lima no cambia de hora: el día se cuenta con cinco horas menos que UTC. */
const DESFASE_DE_LIMA_MS = 5 * 60 * 60 * 1000;

const esObjeto = (valor) => valor !== null && typeof valor === 'object' && !Array.isArray(valor);

/** Los largos de una llamada: lo que entró y lo que salió. */
function tamanos(args, respuesta) {
  const contenido = Array.isArray(respuesta?.content) ? respuesta.content : [];
  let salida = 0;
  let imagenes = 0;
  for (const bloque of contenido) {
    if (bloque?.type === 'text' && typeof bloque.text === 'string') salida += bloque.text.length;
    else imagenes += 1;
  }
  return {
    entrada: esObjeto(args) ? JSON.stringify(args).length : 0,
    salida,
    imagenes,
  };
}

/**
 * Hace que cada herramienta que se registre en este servidor deje su medida.
 *
 * Tiene que ser lo PRIMERO que envuelva `server.registerTool`: así queda por
 * fuera de la guía y del recordatorio, y mide lo que de verdad sale.
 */
function conMedida(server, { licencia, cliente = 'otro', registro = logger, ahora = () => Date.now() } = {}) {
  const registrar = server.registerTool.bind(server);

  const anotar = (tool, inicio, args, respuesta, fallo) => {
    try {
      registro.info(
        {
          medida: MEDIDA,
          tool,
          ...tamanos(args, respuesta),
          conGuia: llevaGuia(respuesta),
          ...(fallo ? { fallo: true } : {}),
          cliente,
          producto: licencia?.productCode ?? null,
          licenseId: licencia?.id ?? null,
          ms: ahora() - inicio,
        },
        'Medida del conector',
      );
    } catch {
      // Sin medida esta vez. La respuesta no depende de esto.
    }
  };

  server.registerTool = (nombre, config, manejador) => {
    if (typeof manejador !== 'function') return registrar(nombre, config, manejador);

    return registrar(nombre, config, async (...argumentos) => {
      const inicio = ahora();
      let respuesta;
      try {
        respuesta = await manejador(...argumentos);
      } catch (error) {
        anotar(nombre, inicio, argumentos[0], null, true);
        throw error;
      }
      anotar(nombre, inicio, argumentos[0], respuesta, respuesta?.isError === true);
      return respuesta;
    });
  };

  return server;
}

// ── Sumar las líneas ─────────────────────────────────────────────────────────

const aTokens = (caracteres) => Math.round(caracteres / CARACTERES_POR_TOKEN);

/** El valor por debajo del cual queda el 95 % de la lista. */
function percentil95(valores) {
  if (valores.length === 0) return 0;
  const orden = [...valores].sort((a, b) => a - b);
  return orden[Math.min(orden.length - 1, Math.ceil(orden.length * 0.95) - 1)];
}

function resumenDe(valores) {
  const total = valores.reduce((suma, v) => suma + v, 0);
  return {
    total,
    media: valores.length > 0 ? Math.round(total / valores.length) : 0,
    p95: percentil95(valores),
    maxima: valores.length > 0 ? Math.max(...valores) : 0,
  };
}

/** El día de Lima de una línea de pino (`time` va en milisegundos). */
function diaDe(linea) {
  const momento = typeof linea.time === 'number' ? linea.time : Date.parse(linea.time);
  if (!Number.isFinite(momento)) return null;
  return new Date(momento - DESFASE_DE_LIMA_MS).toISOString().slice(0, 10);
}

/**
 * Lee el registro y se queda con las medidas.
 *
 * `texto` es la salida de journald tal cual: una línea JSON de pino por
 * renglón, mezclada con todo lo demás que escribe el backend. Lo que no es JSON
 * o no es una medida se ignora sin avisar.
 */
function leerMedidas(texto, { desde = null } = {}) {
  const medidas = [];
  for (const renglon of String(texto).split('\n')) {
    const inicio = renglon.indexOf('{');
    if (inicio === -1) continue;
    let linea;
    try {
      linea = JSON.parse(renglon.slice(inicio));
    } catch {
      continue;
    }
    if (!esObjeto(linea) || linea.medida !== MEDIDA || typeof linea.tool !== 'string') continue;
    const dia = diaDe(linea);
    if (desde && (!dia || dia < desde)) continue;
    medidas.push({
      tool: linea.tool,
      entrada: Number(linea.entrada) || 0,
      salida: Number(linea.salida) || 0,
      imagenes: Number(linea.imagenes) || 0,
      conGuia: linea.conGuia === true,
      fallo: linea.fallo === true,
      cliente: typeof linea.cliente === 'string' ? linea.cliente : 'otro',
      producto: linea.producto ?? null,
      licenseId: linea.licenseId ?? null,
      dia,
    });
  }
  return medidas;
}

/**
 * Las medidas, sumadas: por herramienta y por licencia y día.
 *
 * «Licencia y día» es lo más parecido a «una conversación» que se puede saber
 * desde el servidor, que no ve las conversaciones.
 */
function resumirMedidas(medidas) {
  const porHerramienta = new Map();
  const porLicenciaYDia = new Map();
  const porCliente = new Map();
  let salidaTotal = 0;
  let entradaTotal = 0;

  for (const m of medidas) {
    if (!porHerramienta.has(m.tool)) {
      porHerramienta.set(m.tool, { tool: m.tool, salidas: [], entradas: [], imagenes: 0, conGuia: 0, fallos: 0 });
    }
    const h = porHerramienta.get(m.tool);
    h.salidas.push(m.salida);
    h.entradas.push(m.entrada);
    h.imagenes += m.imagenes;
    if (m.conGuia) h.conGuia += 1;
    if (m.fallo) h.fallos += 1;

    salidaTotal += m.salida;
    entradaTotal += m.entrada;
    porCliente.set(m.cliente, (porCliente.get(m.cliente) ?? 0) + 1);

    if (m.licenseId && m.dia) {
      const clave = `${m.licenseId} ${m.dia}`;
      const d = porLicenciaYDia.get(clave) ?? { llamadas: 0, entrada: 0, salida: 0 };
      d.llamadas += 1;
      d.entrada += m.entrada;
      d.salida += m.salida;
      porLicenciaYDia.set(clave, d);
    }
  }

  const herramientas = [...porHerramienta.values()]
    .map((h) => ({
      tool: h.tool,
      llamadas: h.salidas.length,
      salida: resumenDe(h.salidas),
      entrada: resumenDe(h.entradas),
      imagenes: h.imagenes,
      conGuia: h.conGuia,
      fallos: h.fallos,
    }))
    .sort((a, b) => b.salida.total - a.salida.total);

  const dias = [...porLicenciaYDia.values()];

  return {
    llamadas: medidas.length,
    salidaTotal,
    entradaTotal,
    herramientas,
    clientes: [...porCliente.entries()].sort((a, b) => b[1] - a[1]),
    licenciaYDia: {
      cuantos: dias.length,
      llamadas: resumenDe(dias.map((d) => d.llamadas)),
      entrada: resumenDe(dias.map((d) => d.entrada)),
      salida: resumenDe(dias.map((d) => d.salida)),
    },
  };
}

module.exports = {
  conMedida,
  tamanos,
  leerMedidas,
  resumirMedidas,
  aTokens,
  MEDIDA,
  CARACTERES_POR_TOKEN,
};
