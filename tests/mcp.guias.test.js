'use strict';

/**
 * La guía de uso de una herramienta del conector (`mcp.guias`).
 *
 * Lo largo de una descripción sale de la lista de herramientas y llega con la
 * primera respuesta. Aquí se fija cuándo llega, cuándo no, y que ponerla nunca
 * cambia ni rompe lo que la herramienta devuelve.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  conGuias,
  guiasDe,
  llevaGuia,
  crearMemoria,
  sinArgumentos,
  VENTANA_MS,
  AVISO_DE_APERTURA,
} = require('../src/modules/mcp/mcp.guias');

/** Un servidor que solo apunta lo que se le registra, como el del SDK. */
function servidorDeMentira() {
  const registradas = new Map();
  return {
    registradas,
    registerTool(nombre, config, manejador) {
      registradas.set(nombre, { config, manejador });
      return { nombre };
    },
  };
}

const GUIA = 'CÓMO SE USA\n· Sin argumentos: qué hay en la sesión.\n· codigo: ejecuta R.';
const texto = (contenido) => ({ content: [{ type: 'text', text: contenido }] });

/** Un servidor con una herramienta con guía y un reloj que se mueve a mano. */
function montar({ licencia = { id: 'lic-1' }, config = {}, manejador } = {}) {
  const reloj = { ahora: 1_000_000 };
  const memoria = crearMemoria({ ahora: () => reloj.ahora });
  const server = servidorDeMentira();
  const llamadas = [];
  conGuias(server, licencia, { memoria });
  server.registerTool(
    'trabajar_en_r',
    { title: 'R', description: 'corta', guia: GUIA, inputSchema: { tipo: 'esquema' }, ...config },
    manejador ??
      (async (args, extra) => {
        llamadas.push({ args, extra });
        return texto('resultado');
      }),
  );
  const { config: registrada, manejador: llamar } = server.registradas.get('trabajar_en_r');
  return { server, registrada, llamar, llamadas, reloj, memoria };
}

test('la guía no llega al SDK: se quita de la configuración y lo demás queda igual', () => {
  const { registrada, server } = montar({ config: { guiaApertura: () => false } });
  assert.deepEqual(registrada, { title: 'R', description: 'corta', inputSchema: { tipo: 'esquema' } });
  assert.equal(guiasDe(server).get('trabajar_en_r'), GUIA);
});

test('una herramienta sin guía se registra tal cual, con su mismo handler', () => {
  const server = servidorDeMentira();
  conGuias(server, { id: 'lic-1' });
  const config = { description: 'd' };
  const manejador = async () => texto('x');
  server.registerTool('mi_proyecto', config, manejador);
  assert.equal(server.registradas.get('mi_proyecto').config, config);
  assert.equal(server.registradas.get('mi_proyecto').manejador, manejador);
  assert.equal(guiasDe(server).size, 0);
});

test('una guía vacía no envuelve nada, pero tampoco llega al SDK', () => {
  const server = servidorDeMentira();
  conGuias(server, { id: 'lic-1' });
  const manejador = async () => texto('x');
  server.registerTool('mi_proyecto', { description: 'd', guia: '   ' }, manejador);
  assert.deepEqual(server.registradas.get('mi_proyecto').config, { description: 'd' });
  assert.equal(server.registradas.get('mi_proyecto').manejador, manejador);
});

test('con "guia": true llega sola y no se llama al handler', async () => {
  const { llamar, llamadas } = montar();
  const respuesta = await llamar({ guia: true }, { ctx: 1 });
  assert.equal(llamadas.length, 0, 'no gasta cupo ni anota uso: el handler no corre');
  assert.equal(respuesta.content.length, 1);
  assert.ok(llevaGuia(respuesta));
  assert.ok(respuesta.content[0].text.endsWith(GUIA), 'la guía va entera y tal cual');
  assert.match(respuesta.content[0].text, /"trabajar_en_r"/);
});

test('la primera llamada lleva la guía delante y el resultado intacto detrás', async () => {
  const imagen = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
  const { llamar } = montar({
    manejador: async () => ({ content: [{ type: 'text', text: 'consola' }, imagen], otro: 7 }),
  });
  const respuesta = await llamar({ codigo: 'summary(datos)' });
  assert.ok(llevaGuia(respuesta));
  assert.deepEqual(respuesta.content.slice(1), [{ type: 'text', text: 'consola' }, imagen]);
  assert.equal(respuesta.otro, 7, 'lo que no es content se conserva');
});

test('el handler recibe los mismos argumentos que le mandaron', async () => {
  const { llamar, llamadas } = montar();
  const args = { codigo: '1 + 1' };
  const extra = { ctx: 1 };
  await llamar(args, extra);
  assert.equal(llamadas[0].args, args);
  assert.equal(llamadas[0].extra, extra);
});

test('dentro de la media hora no se repite; pasada sin usarla, vuelve', async () => {
  const { llamar, reloj } = montar();
  assert.ok(llevaGuia(await llamar({ codigo: 'a' })));

  reloj.ahora += VENTANA_MS - 1;
  const segunda = await llamar({ codigo: 'b' });
  assert.deepEqual(segunda, texto('resultado'), 'ni guía ni aviso: no es la llamada de apertura');

  reloj.ahora += VENTANA_MS;
  assert.ok(llevaGuia(await llamar({ codigo: 'c' })));
});

test('mientras se siga usando no se repite, aunque pasen horas', async () => {
  const { llamar, reloj } = montar();
  assert.ok(llevaGuia(await llamar({ codigo: 'a' })));

  // Un análisis largo: una llamada cada 29 minutos durante casi cinco horas.
  for (let i = 0; i < 10; i += 1) {
    reloj.ahora += VENTANA_MS - 60_000;
    assert.ok(!llevaGuia(await llamar({ codigo: 'b' })), `llamada ${i + 1}`);
  }
});

test('un fallo del handler no alarga la media hora', async () => {
  let falla = false;
  const { llamar, reloj } = montar({
    manejador: async () => {
      if (falla) throw new Error('R no responde');
      return texto('resultado');
    },
  });
  await llamar({ codigo: 'a' });

  falla = true;
  reloj.ahora += VENTANA_MS - 1;
  await assert.rejects(() => llamar({ codigo: 'b' }));

  falla = false;
  reloj.ahora += 1;
  assert.ok(llevaGuia(await llamar({ codigo: 'c' })));
});

test('pedirla con "guia": true también la da por leída', async () => {
  const { llamar } = montar();
  await llamar({ guia: true });
  assert.ok(!llevaGuia(await llamar({ codigo: 'a' })));
});

test('la llamada de apertura, ya entregada la guía, dice cómo pedirla', async () => {
  const { llamar } = montar();
  await llamar({ codigo: 'a' });
  const apertura = await llamar({});
  assert.ok(!llevaGuia(apertura));
  assert.deepEqual(apertura.content, [
    { type: 'text', text: 'resultado' },
    { type: 'text', text: AVISO_DE_APERTURA },
  ]);
});

test('la llamada de apertura la puede definir la herramienta', async () => {
  const { llamar } = montar({ config: { guiaApertura: (args) => args.desde === undefined } });
  await llamar({ desde: 40 });
  assert.equal((await llamar({ desde: 80 })).content.length, 1, 'seguir leyendo no es abrir');
  assert.equal((await llamar({})).content.at(-1).text, AVISO_DE_APERTURA);
});

test('sinArgumentos no cuenta "guia" ni lo que llega sin valor', () => {
  assert.ok(sinArgumentos({}));
  assert.ok(sinArgumentos({ guia: false, codigo: undefined }));
  assert.ok(!sinArgumentos({ codigo: '' }));
  assert.ok(!sinArgumentos({ reiniciar: false }));
});

test('si el handler lanza, lanza igual y la guía no se da por entregada', async () => {
  let falla = true;
  const { llamar } = montar({
    manejador: async () => {
      if (falla) throw new Error('R no responde');
      return texto('resultado');
    },
  });
  await assert.rejects(() => llamar({ codigo: 'a' }), /R no responde/);
  falla = false;
  assert.ok(llevaGuia(await llamar({ codigo: 'a' })), 'la siguiente que sale bien sí la lleva');
});

test('una respuesta de error o sin content sale tal cual y no cuenta como entrega', async () => {
  const deError = { isError: true, content: [{ type: 'text', text: 'mal' }] };
  const rara = { content: 'raro' };
  const respuestas = [deError, undefined, rara];
  let i = 0;
  const { llamar } = montar({
    manejador: async () => (i < respuestas.length ? respuestas[i++] : texto('resultado')),
  });
  assert.equal(await llamar({ codigo: 'a' }), deError);
  assert.equal(await llamar({ codigo: 'a' }), undefined);
  assert.equal(await llamar({ codigo: 'a' }), rara);
  assert.ok(llevaGuia(await llamar({ codigo: 'a' })));
});

test('si la memoria falla, la respuesta sale como estaba', async () => {
  const server = servidorDeMentira();
  const memoria = {
    vigente() {
      throw new Error('memoria rota');
    },
    anotar() {},
  };
  conGuias(server, { id: 'lic-1' }, { memoria });
  server.registerTool('trabajar_en_r', { description: 'corta', guia: GUIA }, async () => texto('resultado'));
  const respuesta = await server.registradas.get('trabajar_en_r').manejador({ codigo: 'a' });
  assert.deepEqual(respuesta, texto('resultado'));
});

test('cada licencia y cada herramienta llevan su cuenta', async () => {
  const memoria = crearMemoria({ ahora: () => 5 });
  const llamarCon = (licencia, nombre) => {
    const server = servidorDeMentira();
    conGuias(server, licencia, { memoria });
    server.registerTool(nombre, { description: 'corta', guia: GUIA }, async () => texto('resultado'));
    return server.registradas.get(nombre).manejador({ codigo: 'a' });
  };
  assert.ok(llevaGuia(await llamarCon({ id: 'lic-1' }, 'trabajar_en_r')));
  assert.ok(!llevaGuia(await llamarCon({ id: 'lic-1' }, 'trabajar_en_r')), 'otro servidor, misma licencia');
  assert.ok(llevaGuia(await llamarCon({ id: 'lic-2' }, 'trabajar_en_r')), 'otra licencia');
  assert.ok(llevaGuia(await llamarCon({ id: 'lic-1' }, 'ver_mi_documento')), 'otra herramienta');
});

test('la memoria tiene tope: salen primero las caducadas y luego la más antigua', () => {
  const reloj = { ahora: 0 };
  const memoria = crearMemoria({ ventanaMs: 100, maximo: 3, ahora: () => reloj.ahora });
  memoria.anotar('a');
  reloj.ahora = 50;
  memoria.anotar('b');
  memoria.anotar('c');

  reloj.ahora = 120; // «a» ya caducó
  memoria.anotar('d');
  assert.equal(memoria.recordadas, 3);
  assert.ok(memoria.vigente('b') && memoria.vigente('c') && memoria.vigente('d'));

  memoria.anotar('e'); // ninguna caducada: se va la más antigua, «b»
  assert.equal(memoria.recordadas, 3);
  assert.ok(!memoria.vigente('b'));
  assert.ok(memoria.vigente('c') && memoria.vigente('d') && memoria.vigente('e'));
});

test('llevaGuia no se confunde con una respuesta normal', () => {
  assert.ok(!llevaGuia(texto('resultado')));
  assert.ok(!llevaGuia({ content: [{ type: 'image', data: 'x' }] }));
  assert.ok(!llevaGuia(undefined));
  assert.ok(!llevaGuia({ content: [] }));
});
