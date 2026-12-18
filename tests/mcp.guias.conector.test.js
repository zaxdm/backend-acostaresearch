'use strict';

/**
 * Las guías de las cuatro herramientas largas del conector, enganchadas.
 *
 * El 17-dic-2026 lo largo de `trabajar_en_r`, `ver_mi_documento`,
 * `formato_de_la_universidad` y `analisis_cualitativo` pasó de la descripción a
 * `guia:` (ver `mcp.guias`). La guía tiene que ser, letra por letra, la
 * descripción de antes —guardada en `fixtures/descripciones-antes-17dic.json`—
 * y la descripción corta, solo frases de esa guía en su orden más el cierre que
 * dice cómo pedirla. Son instrucciones a un modelo: ni una frase nueva.
 *
 * El servidor es el `McpServer` de verdad del SDK con un `registerTool` que
 * además apunta lo que le llega, así que también se puede hablar con él por un
 * transporte en memoria. No toca la base: con "guia": true no se llama al
 * handler.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ruta = require.resolve('@modelcontextprotocol/server');
const real = require('@modelcontextprotocol/server');

/** Servidor → `Map` de herramienta a la configuración que llegó al SDK. */
const configuraciones = new WeakMap();

require.cache[ruta] = {
  id: ruta,
  filename: ruta,
  loaded: true,
  exports: {
    ...real,
    McpServer: class extends real.McpServer {
      registerTool(nombre, config, manejador) {
        if (!configuraciones.has(this)) configuraciones.set(this, new Map());
        configuraciones.get(this).set(nombre, config);
        return super.registerTool(nombre, config, manejador);
      }
    },
  },
};

const { construirServidor } = require('../src/modules/mcp/mcp.tools');
const { guiasDe, CIERRE_DE_LA_DESCRIPCION } = require('../src/modules/mcp/mcp.guias');
const ANTES = require('./fixtures/descripciones-antes-17dic.json');

const CUATRO = ['formato_de_la_universidad', 'trabajar_en_r', 'ver_mi_documento', 'analisis_cualitativo'];

function montar(productCode) {
  const server = construirServidor({ id: `guias-${productCode}`, productCode, user: { id: 'guias' } });
  return { server, registradas: configuraciones.get(server) };
}

const esquemaDe = (config) => config.inputSchema['~standard'].jsonSchema.input();

/** Los trozos de la descripción corta: por frases y por renglones. */
const trozos = (texto) =>
  texto
    .split(/(?<=\.)\s+|\n+/)
    .map((t) => t.trim())
    .filter(Boolean);

for (const [productCode, antes] of Object.entries(ANTES)) {
  test(`${productCode}: la guía es la descripción de antes, letra por letra`, () => {
    const { server, registradas } = montar(productCode);
    const guias = guiasDe(server);
    // Se mira entre las registradas: `conGuias` va por fuera del filtro docente y
    // apunta también la guía de las que ese filtro descarta, que nunca se listan.
    const conGuia = [...registradas.keys()].filter((nombre) => guias.has(nombre));
    assert.deepEqual(conGuia.sort(), Object.keys(antes).sort(), 'solo estas herramientas llevan guía');
    for (const [nombre, descripcion] of Object.entries(antes)) {
      assert.equal(guias.get(nombre), descripcion, `${nombre}: la guía no es la descripción de antes`);
    }
  });

  test(`${productCode}: la descripción corta son frases de la guía, en su orden, y el cierre`, () => {
    const { registradas } = montar(productCode);
    for (const [nombre, guia] of Object.entries(antes)) {
      const descripcion = registradas.get(nombre).description;
      assert.ok(descripcion.endsWith(CIERRE_DE_LA_DESCRIPCION), `${nombre}: falta el cierre`);
      assert.ok(descripcion.length < guia.length, `${nombre}: la corta no es más corta`);
      const cuerpo = descripcion.slice(0, -CIERRE_DE_LA_DESCRIPCION.length);
      let desde = 0;
      for (const trozo of trozos(cuerpo)) {
        const donde = guia.indexOf(trozo, desde);
        assert.notEqual(donde, -1, `${nombre}: «${trozo.slice(0, 80)}…» no está en la guía, o no en su orden`);
        desde = donde + trozo.length;
      }
    }
  });

  test(`${productCode}: el esquema admite "guia" sola y no llega nada de la guía al SDK`, () => {
    const { registradas } = montar(productCode);
    for (const [nombre, config] of registradas) {
      assert.ok(!('guia' in config), `${nombre}: "guia" llegó a la configuración del SDK`);
      assert.ok(!('guiaApertura' in config), `${nombre}: "guiaApertura" llegó a la configuración del SDK`);
    }
    for (const nombre of Object.keys(antes)) {
      const esquema = esquemaDe(registradas.get(nombre));
      assert.equal(esquema.properties.guia?.type, 'boolean', `${nombre}: sin parámetro "guia"`);
      assert.equal(Object.keys(esquema.properties).at(-1), 'guia', `${nombre}: "guia" va al final`);
      assert.equal(esquema.required, undefined, `${nombre}: con "required", { "guia": true } no valida`);
    }
  });
}

// ── Con el SDK de verdad, por un transporte en memoria ───────────────────────

/** Un cliente mínimo de JSON-RPC: el SDK del cliente no está instalado. */
async function conectar(productCode) {
  const { server } = montar(productCode);
  const [cliente, lado] = real.InMemoryTransport.createLinkedPair();
  const pendientes = new Map();
  cliente.onmessage = (mensaje) => {
    if (mensaje.id !== undefined && pendientes.has(mensaje.id)) {
      pendientes.get(mensaje.id)(mensaje);
      pendientes.delete(mensaje.id);
    }
  };
  let siguiente = 0;
  const pedir = (method, params) =>
    new Promise((resolver) => {
      siguiente += 1;
      pendientes.set(siguiente, resolver);
      cliente.send({ jsonrpc: '2.0', id: siguiente, method, params });
    });

  await server.connect(lado);
  await cliente.start();
  await pedir('initialize', {
    protocolVersion: real.LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'prueba', version: '1' },
  });
  await cliente.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return { pedir, cerrar: () => server.close() };
}

for (const productCode of ['METODO_DE_TESIS_HUMANIZADOR', 'SESIONES']) {
  test(`${productCode}: tools/list sin "guia" y { "guia": true } devuelve la guía`, async () => {
    const { pedir, cerrar } = await conectar(productCode);
    try {
      const lista = await pedir('tools/list', {});
      for (const herramienta of lista.result.tools) {
        assert.ok(!('guia' in herramienta), `${herramienta.name}: lleva "guia" en tools/list`);
        assert.ok(!('guiaApertura' in herramienta), `${herramienta.name}: lleva "guiaApertura" en tools/list`);
        assert.ok(!JSON.stringify(herramienta._meta ?? {}).includes('guia'), `${herramienta.name}: "guia" en _meta`);
      }

      for (const [nombre, guia] of Object.entries(ANTES[productCode])) {
        const respuesta = await pedir('tools/call', { name: nombre, arguments: { guia: true } });
        assert.equal(respuesta.error, undefined, `${nombre}: ${JSON.stringify(respuesta.error)}`);
        assert.notEqual(respuesta.result.isError, true, `${nombre}: ${JSON.stringify(respuesta.result)}`);
        assert.equal(respuesta.result.content.length, 1);
        assert.ok(respuesta.result.content[0].text.endsWith(guia), `${nombre}: la respuesta no es la guía`);
      }
    } finally {
      await cerrar();
    }
  });
}

test('las cuatro herramientas están donde se esperaban', () => {
  for (const nombre of CUATRO) assert.ok(ANTES.METODO_DE_TESIS_HUMANIZADOR[nombre], nombre);
  assert.deepEqual(Object.keys(ANTES.SESIONES), ['formato_de_la_universidad']);
});
