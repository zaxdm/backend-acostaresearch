'use strict';

/**
 * Cuánto pesa la lista de herramientas del conector (`tools/list`).
 *
 * Es lo que el asistente del tesista carga en CADA conversación antes de que
 * él escriba nada, y lo relee en cada mensaje: las instrucciones del servidor
 * y, de cada herramienta, su descripción y su esquema. El 17-dic-2026 eran
 * 79 155 caracteres para la tesis, unos 25 000 tokens.
 *
 * Monta el servidor con un `McpServer` de mentira que solo apunta lo que se le
 * registra, como `tests/mcp.descripciones.test.js`: no toca la base ni abre
 * conexiones, porque el trabajo de verdad vive en los handlers y aquí no se
 * llama a ninguno.
 *
 * Uso (desde backend/):
 *   node scripts/medir-lista-conector.js                 → un renglón por producto
 *   node scripts/medir-lista-conector.js --detalle       → y uno por herramienta
 *   node scripts/medir-lista-conector.js --detalle METODO_DE_TESIS_HUMANIZADOR
 *
 * Los tokens son aproximados (3,3 caracteres por token).
 */

const ruta = require.resolve('@modelcontextprotocol/server');
const real = require('@modelcontextprotocol/server');

let actual = null;

require.cache[ruta] = {
  id: ruta,
  filename: ruta,
  loaded: true,
  exports: {
    ...real,
    McpServer: class {
      constructor(_info, opciones) {
        this.registradas = new Map();
        this.instrucciones = opciones?.instructions ?? '';
        actual = this;
      }

      registerTool(nombre, config) {
        this.registradas.set(nombre, config);
      }
    },
  },
};

const { construirServidor } = require('../src/modules/mcp/mcp.tools');
const { guiasDe } = require('../src/modules/mcp/mcp.guias');
const { aTokens } = require('../src/modules/mcp/mcp.medida');

/**
 * Uno por perfil. El perfil sale del principio del código (`producto.perfil`),
 * así que para medir basta con que empiece como los de verdad.
 */
const PRODUCTOS = [
  'METODO_DE_TESIS_HUMANIZADOR',
  'METODO_9_SKILLS',
  'ARTICULO_SCIENTIFICOS',
  'INFORME_ESTUDIANTIL',
  'TSP',
  'LIBRO',
  'TALLER',
  'SESIONES',
];

const miles = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

/** El JSON Schema de verdad: `fromJsonSchema` lo esconde tras un envoltorio. */
function esquemaDe(config) {
  try {
    return config.inputSchema?.['~standard']?.jsonSchema?.input() ?? config.inputSchema ?? {};
  } catch {
    return {};
  }
}

function medir(producto) {
  actual = null;
  construirServidor({ id: 'medir-lista', productCode: producto, user: { id: 'medir-lista' } });
  const guias = guiasDe(actual);
  const herramientas = [...actual.registradas.entries()]
    .map(([nombre, config]) => {
      const descripcion = (config.description ?? '').length;
      const esquema = JSON.stringify(esquemaDe(config)).length;
      return { nombre, descripcion, esquema, total: descripcion + esquema, guia: (guias.get(nombre) ?? '').length };
    })
    .sort((a, b) => b.total - a.total);

  const suma = (campo) => herramientas.reduce((total, h) => total + h[campo], 0);
  return {
    producto,
    herramientas,
    instrucciones: actual.instrucciones.length,
    descripciones: suma('descripcion'),
    esquemas: suma('esquema'),
    guias: suma('guia'),
  };
}

function main() {
  const argumentos = process.argv.slice(2);
  const detalle = argumentos.includes('--detalle');
  const pedidos = argumentos.filter((a) => !a.startsWith('--'));
  const lineas = [];

  for (const producto of pedidos.length > 0 ? pedidos : PRODUCTOS) {
    const m = medir(producto);
    const total = m.instrucciones + m.descripciones + m.esquemas;
    lineas.push(
      `${producto}: ${m.herramientas.length} herramientas · instrucciones ${miles(m.instrucciones)} · ` +
        `descripciones ${miles(m.descripciones)} · esquemas ${miles(m.esquemas)} · ` +
        `TOTAL ${miles(total)} caracteres (≈ ${miles(aTokens(total))} tokens)` +
        (m.guias > 0 ? ` · fuera de la lista, en guías: ${miles(m.guias)}` : ''),
    );
    if (detalle) {
      lineas.push('    total  descripción  esquema     guía  herramienta');
      for (const h of m.herramientas) {
        lineas.push(
          `${miles(h.total).padStart(9)}  ${miles(h.descripcion).padStart(11)}  ${miles(h.esquema).padStart(7)}  ` +
            `${(h.guia > 0 ? miles(h.guia) : '—').padStart(7)}  ${h.nombre}`,
        );
      }
      lineas.push('');
    }
  }

  // El logger y Prisma dejan cosas abiertas al cargarse: sin el `exit`, el script no
  // termina. Va cuando ya se escribió todo, para no cortar la salida si va a un archivo.
  process.stdout.write(`${lineas.join('\n')}\n`, () => process.exit(0));
}

main();
