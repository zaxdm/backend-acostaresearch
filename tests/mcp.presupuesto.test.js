'use strict';

/**
 * Lo que pesa la lista de herramientas del conector, con techo.
 *
 * La lista (`tools/list`) viaja entera en cada conversación del tesista y su
 * asistente la relee en cada mensaje. El 17-dic-2026 se sacó lo largo de cuatro
 * descripciones a su guía (ver `mcp.guias`) y la lista de la tesis bajó de
 * 82 902 a 70 109 caracteres. Estos techos son para que no vuelva a subir sin
 * que nadie lo note: dejan un 3 % de margen al total y un 10 % a cada una de
 * esas cuatro descripciones.
 *
 * Si una prueba de aquí falla, no subas el techo sin más: lo que sirve para
 * decidir CUÁNDO usar la herramienta va en `description`; el CÓMO —paso a paso,
 * listas, modos— va en `guia:` al registrarla, y llega con su primera
 * respuesta. Mide con `node scripts/medir-lista-conector.js --detalle`.
 *
 * Mismo `McpServer` de mentira que `mcp.descripciones`: no toca la base.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ruta = require.resolve('@modelcontextprotocol/server');
const real = require('@modelcontextprotocol/server');

let registradas = null;

require.cache[ruta] = {
  id: ruta,
  filename: ruta,
  loaded: true,
  exports: {
    fromJsonSchema: real.fromJsonSchema,
    McpServer: class {
      registerTool(nombre, config) {
        registradas.set(nombre, config);
      }
    },
  },
};

const { construirServidor } = require('../src/modules/mcp/mcp.tools');

const PRODUCTO = 'METODO_DE_TESIS_HUMANIZADOR';

/** Descripciones + esquemas de toda la lista: 67 239 el 17-dic-2026, más un 3 %. */
const TECHO_DE_LA_LISTA = 69_257;

/** Cada descripción corta del 17-dic-2026, más un 10 %. */
const TECHO_POR_DESCRIPCION = {
  trabajar_en_r: 2_861, // 2 600
  ver_mi_documento: 2_439, // 2 217
  formato_de_la_universidad: 1_842, // 1 674
  analisis_cualitativo: 1_076, // 978
};

const POR_QUE =
  'lo largo va en `guia:` al registrar la herramienta, no en `description` (ver src/modules/mcp/mcp.guias.js)';

registradas = new Map();
construirServidor({ productCode: PRODUCTO });

const esquemaDe = (config) => config.inputSchema?.['~standard']?.jsonSchema?.input?.() ?? config.inputSchema ?? {};

test(`la lista de herramientas de ${PRODUCTO} no pasa de su techo`, () => {
  let total = 0;
  for (const config of registradas.values()) {
    total += (config.description ?? '').length + JSON.stringify(esquemaDe(config)).length;
  }
  assert.ok(
    total <= TECHO_DE_LA_LISTA,
    `descripciones + esquemas suman ${total} caracteres (techo ${TECHO_DE_LA_LISTA}): ${POR_QUE}`,
  );
});

for (const [nombre, techo] of Object.entries(TECHO_POR_DESCRIPCION)) {
  test(`la descripción de ${nombre} no pasa de su techo`, () => {
    const largo = registradas.get(nombre).description.length;
    assert.ok(largo <= techo, `${nombre}: la descripción mide ${largo} caracteres (techo ${techo}): ${POR_QUE}`);
  });
}
