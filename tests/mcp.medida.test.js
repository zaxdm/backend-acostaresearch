'use strict';

/**
 * La medida del conector (`mcp.medida`): cuánto pesa cada respuesta.
 *
 * Una línea de registro por llamada, con los largos y nada del contenido, y la
 * suma de esas líneas. Lo que se fija aquí es que medir no cambia ni rompe una
 * respuesta, y que la suma cuadra.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { conMedida, tamanos, leerMedidas, resumirMedidas, aTokens, MEDIDA } = require('../src/modules/mcp/mcp.medida');
const { conGuias, crearMemoria } = require('../src/modules/mcp/mcp.guias');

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

function registroDeMentira() {
  const lineas = [];
  return { lineas, info: (datos, mensaje) => lineas.push({ ...datos, msg: mensaje }) };
}

const LICENCIA = { id: 'lic-1', productCode: 'METODO_DE_TESIS_HUMANIZADOR' };
const texto = (contenido) => ({ content: [{ type: 'text', text: contenido }] });

function montar({ manejador, registro = registroDeMentira(), reloj = { ahora: 100 } } = {}) {
  const server = servidorDeMentira();
  conMedida(server, { licencia: LICENCIA, cliente: 'chatgpt', registro, ahora: () => reloj.ahora });
  server.registerTool('ver_capitulo', { description: 'd' }, manejador);
  return { server, registro, reloj, llamar: server.registradas.get('ver_capitulo').manejador };
}

test('mide el texto que sale, cuenta las imágenes y el largo de lo que entró', async () => {
  const respuesta = {
    content: [
      { type: 'text', text: 'ñandú' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: '123' },
    ],
  };
  const { llamar, registro, reloj } = montar({
    manejador: async () => {
      reloj.ahora += 40;
      return respuesta;
    },
  });
  const args = { capitulo: 'marco-teorico', texto: true };

  assert.equal(await llamar(args, { ctx: 1 }), respuesta, 'la respuesta es la misma, sin copiar');
  assert.deepEqual(registro.lineas, [
    {
      medida: MEDIDA,
      tool: 'ver_capitulo',
      entrada: JSON.stringify(args).length,
      salida: 8,
      imagenes: 1,
      conGuia: false,
      cliente: 'chatgpt',
      producto: 'METODO_DE_TESIS_HUMANIZADOR',
      licenseId: 'lic-1',
      ms: 40,
      msg: 'Medida del conector',
    },
  ]);
});

test('en el registro no va nada de lo que escribió el tesista', async () => {
  const { llamar, registro } = montar({ manejador: async () => texto('la respuesta secreta') });
  await llamar({ texto: 'mi capítulo secreto' });
  const linea = JSON.stringify(registro.lineas[0]);
  assert.ok(!linea.includes('secret'), 'solo largos, nunca contenido');
});

test('el handler recibe los mismos argumentos', async () => {
  const recibidos = [];
  const { llamar } = montar({
    manejador: async (...argumentos) => {
      recibidos.push(argumentos);
      return texto('x');
    },
  });
  const args = { capitulo: 'a' };
  const extra = { ctx: 1 };
  await llamar(args, extra);
  assert.equal(recibidos[0][0], args);
  assert.equal(recibidos[0][1], extra);
});

test('si el handler lanza, se anota el fallo y se lanza el mismo error', async () => {
  const error = new Error('base caída');
  const { llamar, registro } = montar({
    manejador: async () => {
      throw error;
    },
  });
  await assert.rejects(() => llamar({ capitulo: 'a' }), (lanzado) => lanzado === error);
  assert.equal(registro.lineas.length, 1);
  assert.equal(registro.lineas[0].fallo, true);
  assert.equal(registro.lineas[0].salida, 0);
});

test('una respuesta de error se mide y se marca', async () => {
  const { llamar, registro } = montar({
    manejador: async () => ({ isError: true, content: [{ type: 'text', text: 'mal' }] }),
  });
  await llamar({});
  assert.equal(registro.lineas[0].fallo, true);
  assert.equal(registro.lineas[0].salida, 3);
});

test('si el registro falla, la respuesta sale igual', async () => {
  const registro = {
    info() {
      throw new Error('disco lleno');
    },
  };
  const { llamar } = montar({ registro, manejador: async () => texto('resultado') });
  assert.deepEqual(await llamar({}), texto('resultado'));
});

test('respuestas raras no rompen la medida', () => {
  assert.deepEqual(tamanos(undefined, undefined), { entrada: 0, salida: 0, imagenes: 0 });
  assert.deepEqual(tamanos('texto', { content: 'raro' }), { entrada: 0, salida: 0, imagenes: 0 });
  assert.deepEqual(tamanos({}, { content: [null, { type: 'text' }] }), { entrada: 2, salida: 0, imagenes: 2 });
});

test('convive con un filtro puesto después: lo filtrado no se registra', async () => {
  const server = servidorDeMentira();
  const registro = registroDeMentira();
  conMedida(server, { licencia: LICENCIA, registro });

  // El mismo filtro que `construirServidor` pone para el perfil docente.
  const permitidas = new Set(['redactar']);
  const registrar = server.registerTool.bind(server);
  server.registerTool = (nombre, ...resto) => (permitidas.has(nombre) ? registrar(nombre, ...resto) : undefined);

  server.registerTool('redactar', { description: 'd' }, async () => texto('paso 1'));
  server.registerTool('trabajar_en_r', { description: 'd' }, async () => texto('R'));

  assert.deepEqual([...server.registradas.keys()], ['redactar']);
  await server.registradas.get('redactar').manejador({ capitulo: 'a' });
  assert.equal(registro.lineas[0].tool, 'redactar');
});

test('puesta lo primero, mide también la guía que viaja en la respuesta', async () => {
  const server = servidorDeMentira();
  const registro = registroDeMentira();
  conMedida(server, { licencia: LICENCIA, registro });
  conGuias(server, LICENCIA, { memoria: crearMemoria({ ahora: () => 1 }) });

  server.registerTool('trabajar_en_r', { description: 'corta', guia: 'G'.repeat(500) }, async () => texto('R'));
  const { config, manejador } = server.registradas.get('trabajar_en_r');
  assert.deepEqual(config, { description: 'corta' }, 'la guía tampoco llega al SDK con las dos puestas');

  await manejador({ codigo: 'a' });
  await manejador({ codigo: 'b' });
  await manejador({ guia: true });

  assert.deepEqual(
    registro.lineas.map((l) => [l.conGuia, l.salida > 500]),
    [
      [true, true],
      [false, false],
      [true, true],
    ],
  );
});

// ── Sumar las líneas ─────────────────────────────────────────────────────────

/** Una línea como la escribe pino en producción. */
const linea = (datos) =>
  JSON.stringify({ level: 30, time: Date.parse('2026-12-18T15:00:00Z'), pid: 1, medida: MEDIDA, ...datos });

test('lee las medidas de un registro mezclado con todo lo demás', () => {
  const registro = [
    '{"level":30,"time":1,"msg":"Servidor escuchando"}',
    linea({ tool: 'redactar', entrada: 100, salida: 9000, imagenes: 0, conGuia: false, cliente: 'claude', licenseId: 'L1' }),
    'dic 18 10:00:00 vps node[77]: ' + linea({ tool: 'trabajar_en_r', entrada: 300, salida: 2000, imagenes: 2, conGuia: true, licenseId: 'L1' }),
    'esto no es JSON {',
    '',
    linea({ medida: 'otra-cosa', tool: 'x' }),
  ].join('\n');

  const medidas = leerMedidas(registro);
  assert.deepEqual(
    medidas.map((m) => [m.tool, m.salida, m.imagenes, m.conGuia, m.cliente, m.dia]),
    [
      ['redactar', 9000, 0, false, 'claude', '2026-12-18'],
      ['trabajar_en_r', 2000, 2, true, 'otro', '2026-12-18'],
    ],
  );
});

test('el día es el de Lima, y --desde corta por él', () => {
  const noche = linea({ tool: 'redactar', salida: 1, time: Date.parse('2026-12-19T03:30:00Z') }); // 22:30 del 18 en Lima
  const manana = linea({ tool: 'redactar', salida: 2, time: Date.parse('2026-12-19T13:00:00Z') });
  assert.deepEqual(leerMedidas(`${noche}\n${manana}`).map((m) => m.dia), ['2026-12-18', '2026-12-19']);
  assert.deepEqual(leerMedidas(`${noche}\n${manana}`, { desde: '2026-12-19' }).map((m) => m.salida), [2]);
});

test('suma por herramienta, de mayor a menor, y por licencia y día', () => {
  const medidas = leerMedidas(
    [
      linea({ tool: 'redactar', entrada: 100, salida: 9000, licenseId: 'L1', cliente: 'claude' }),
      linea({ tool: 'redactar', entrada: 200, salida: 3000, licenseId: 'L2', cliente: 'claude' }),
      linea({ tool: 'guardar_capitulo', entrada: 20000, salida: 400, licenseId: 'L1', cliente: 'chatgpt' }),
      linea({ tool: 'trabajar_en_r', entrada: 50, salida: 600, imagenes: 1, conGuia: true, fallo: true, licenseId: 'L1', cliente: 'claude' }),
    ].join('\n'),
  );
  const r = resumirMedidas(medidas);

  assert.equal(r.llamadas, 4);
  assert.equal(r.salidaTotal, 13000);
  assert.equal(r.entradaTotal, 20350);
  assert.deepEqual(r.herramientas.map((h) => h.tool), ['redactar', 'trabajar_en_r', 'guardar_capitulo']);
  assert.deepEqual(r.herramientas[0].salida, { total: 12000, media: 6000, p95: 9000, maxima: 9000 });
  assert.deepEqual(r.herramientas[2].entrada, { total: 20000, media: 20000, p95: 20000, maxima: 20000 });
  assert.deepEqual(
    [r.herramientas[1].imagenes, r.herramientas[1].conGuia, r.herramientas[1].fallos],
    [1, 1, 1],
  );
  assert.deepEqual(r.clientes, [
    ['claude', 3],
    ['chatgpt', 1],
  ]);

  // L1 ese día: 3 llamadas, 20 150 de entrada y 10 000 de salida. L2: 1, 200 y 3 000.
  assert.equal(r.licenciaYDia.cuantos, 2);
  assert.deepEqual(r.licenciaYDia.llamadas, { total: 4, media: 2, p95: 3, maxima: 3 });
  assert.equal(r.licenciaYDia.entrada.maxima, 20150);
  assert.equal(r.licenciaYDia.salida.media, 6500);
});

test('sin medidas, la suma sale en ceros y no falla', () => {
  const r = resumirMedidas([]);
  assert.equal(r.llamadas, 0);
  assert.deepEqual(r.herramientas, []);
  assert.deepEqual(r.licenciaYDia.salida, { total: 0, media: 0, p95: 0, maxima: 0 });
});

test('el p95 no es la máxima cuando hay muchas llamadas', () => {
  const lineas = Array.from({ length: 100 }, (_, i) => linea({ tool: 'redactar', salida: i + 1 })).join('\n');
  const [redactar] = resumirMedidas(leerMedidas(lineas)).herramientas;
  assert.equal(redactar.salida.p95, 95);
  assert.equal(redactar.salida.maxima, 100);
});

test('los tokens son una aproximación de 3,3 caracteres', () => {
  assert.equal(aTokens(3300), 1000);
});
