'use strict';

/**
 * El anuncio mensual del Método a quien nunca compró: cuál le toca, cuándo,
 * que no se repita, que respete la pausa, el tope y la baja, y que lleve
 * «PUBLICIDAD» y la baja en un clic.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.ANUNCIOS_METODO_ACTIVOS = 'true';
process.env.ANUNCIOS_METODO_MAX_DIA = '2';
process.env.ANUNCIO_OFERTA_PRECIO = '110';
process.env.ANUNCIO_OFERTA_URL = 'https://pay.hotmart.com/S107921285K?off=prueba';
process.env.SUPPORT_WHATSAPP_URL = 'https://wa.me/51923095940';

const sustituir = (modulo, exports) => {
  const id = require.resolve(modulo);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const DIA = 24 * 60 * 60 * 1000;
const AHORA = new Date('2026-12-10T15:00:00Z');
const hace = (dias) => new Date(AHORA.getTime() - dias * DIA);

const base = { usuarios: [], enviados: [], creados: [], resenas: [], filtro: null };
const correos = [];

sustituir('../src/lib/prisma', {
  user: {
    findMany: async (consulta) => {
      base.filtro = consulta.where;
      return base.usuarios;
    },
  },
  avisoAvance: {
    findMany: async () => base.enviados,
    create: async ({ data }) => {
      base.creados.push(data);
      return data;
    },
  },
  resenaServicio: { findMany: async () => base.resenas },
  plan: { findUnique: async () => ({ priceCents: 15900 }) },
});
sustituir('../src/lib/mailer', {
  sendMail: async (mensaje) => {
    correos.push(mensaje);
    return { messageId: 'x' };
  },
});

const anuncios = require('../src/modules/avisos/anuncios.service');
const { piezaQueToca, leTocaYa, numeroVisible } = anuncios;
const { INFORMATIVOS, OFERTAS } = require('../src/modules/avisos/anuncios.plantillas');

function reiniciar() {
  base.usuarios = [];
  base.enviados = [];
  base.creados = [];
  base.resenas = [];
  correos.length = 0;
}

const usuario = (id, dias = 40) => ({ id, email: `${id}@example.com`, firstName: 'Ana', createdAt: hace(dias) });

// ── Cuál le toca ────────────────────────────────────────────────────────────

test('doce correos seguidos: nunca se repite uno y cada tercero es la oferta', () => {
  for (const userId of ['u-1', 'u-2', 'u-3', 'u-4']) {
    const recibidas = [];
    for (let numero = 1; numero <= 12; numero += 1) {
      const pieza = piezaQueToca({ numero, userId, yaRecibidas: recibidas, hayResena: true });
      assert.ok(pieza, `al correo ${numero} le toca algo`);
      assert.equal(pieza.pieza.startsWith('oferta'), numero % 3 === 0, `correo ${numero}`);
      recibidas.push(pieza.pieza);
    }
    assert.equal(new Set(recibidas).size, 12, 'los doce son distintos');
  }
});

test('no todas las cuentas empiezan por el mismo texto', () => {
  const primeros = new Set(
    Array.from({ length: 30 }, (_, i) => piezaQueToca({ numero: 1, userId: `u-${i}`, hayResena: true }).pieza),
  );
  assert.ok(primeros.size >= 4);
});

test('sin reseña aprobada nunca sale el informativo de la reseña', () => {
  for (let i = 0; i < 30; i += 1) {
    const recibidas = [];
    for (const numero of [1, 2, 4, 5, 7, 8, 10]) {
      const pieza = piezaQueToca({ numero, userId: `u-${i}`, yaRecibidas: recibidas, hayResena: false });
      assert.notEqual(pieza.pieza, 'resena');
      recibidas.push(pieza.pieza);
    }
  }
});

test('cuándo le toca: a los 30 días de la cuenta, luego 30 después del anterior, y hasta el tope', () => {
  const base_ = { ahora: AHORA, tope: 12 };
  assert.equal(leTocaYa({ ...base_, creadaAt: hace(29), ultimoAt: null, enviados: 0 }), false);
  assert.equal(leTocaYa({ ...base_, creadaAt: hace(30), ultimoAt: null, enviados: 0 }), true);
  assert.equal(leTocaYa({ ...base_, creadaAt: hace(400), ultimoAt: hace(10), enviados: 1 }), false);
  assert.equal(leTocaYa({ ...base_, creadaAt: hace(400), ultimoAt: hace(31), enviados: 1 }), true);
  assert.equal(leTocaYa({ ...base_, creadaAt: hace(400), ultimoAt: hace(31), enviados: 12 }), false);
});

test('el número de WhatsApp se enseña legible', () => {
  assert.equal(numeroVisible('https://wa.me/51923095940'), '923 095 940');
  assert.equal(numeroVisible(''), '');
});

test('las plantillas: «PUBLICIDAD» en el asunto, baja al pie y marca en los enlaces', () => {
  const datos = {
    firstName: 'Ana',
    email: 'ana@example.com',
    baja: 'https://api.example.com/baja',
    resena: { nombre: 'Luis', oficio: 'Enfermería', comentario: 'Me ayudó mucho con el marco teórico.' },
    oferta: { precio: 110, normal: 159, url: 'https://pay.hotmart.com/X?off=y' },
    whatsapp: { href: 'https://wa.me/51923095940?text=hola', numero: '923 095 940' },
  };
  for (const pieza of [...INFORMATIVOS, ...OFERTAS]) {
    const m = pieza.armar(datos);
    assert.match(m.subject, /^PUBLICIDAD · /, pieza.pieza);
    assert.ok(m.html.includes(datos.baja) && m.text.includes(datos.baja), `${pieza.pieza} lleva la baja`);
    assert.match(m.html, /utm_campaign=metodo/, `${pieza.pieza} lleva la marca`);
  }
  const oferta = OFERTAS[0].armar(datos);
  assert.match(oferta.text, /S\/110 en lugar de S\/159/);
  assert.match(oferta.html, /pay\.hotmart\.com\/X\?off=y&amp;utm_|pay\.hotmart\.com\/X\?off=y&utm_/);
  assert.match(oferta.html, /923 095 940/);
  assert.match(oferta.text, /ana@example\.com/);
});

// ── La pasada ───────────────────────────────────────────────────────────────

test('la consulta deja fuera a quien compró, se dio de baja, nunca entró o viene de prueba', async () => {
  reiniciar();
  await anuncios.enviarDelDia({ ahora: AHORA, soloVer: true });
  const f = base.filtro;
  assert.deepEqual(f.licenses, { none: {} });
  assert.deepEqual(f.payments, { none: { status: 'PAID' } });
  assert.equal(f.avisosApagadosAt, null);
  assert.equal(f.trialLinkId, null);
  assert.deepEqual(f.lastLoginAt, { not: null });
  assert.equal(f.role, 'USER');
});

test('manda, apunta número y pieza, respeta el máximo del día y lleva la cabecera de baja', async () => {
  reiniciar();
  base.usuarios = [usuario('u-1'), usuario('u-2'), usuario('u-3')];
  const r = await anuncios.enviarDelDia({ ahora: AHORA });
  assert.equal(r.enviados, 2, 'máximo 2 por pasada en esta prueba');
  assert.equal(correos.length, 2);
  assert.match(correos[0].headers['List-Unsubscribe'], /avisos\/baja\?u=u-1/);
  assert.match(base.creados[0].clave, /^1:/);
  assert.equal(base.creados[0].tipo, 'ANUNCIO_METODO');
});

test('no escribe a quien recibió cualquier correo hace menos de 3 días ni repite antes de 30', async () => {
  reiniciar();
  base.usuarios = [usuario('u-1', 200), usuario('u-2', 200)];
  base.enviados = [
    { userId: 'u-1', tipo: 'SIN_CONECTAR', clave: 'x', enviadoAt: hace(1) },
    { userId: 'u-2', tipo: 'ANUNCIO_METODO', clave: '1:tema', enviadoAt: hace(20) },
  ];
  const r = await anuncios.enviarDelDia({ ahora: AHORA });
  assert.equal(r.enviados, 0);
});

test('el segundo correo no repite el primero', async () => {
  reiniciar();
  base.usuarios = [usuario('u-2', 200)];
  const primera = piezaQueToca({ numero: 1, userId: 'u-2' }).pieza;
  base.enviados = [{ userId: 'u-2', tipo: 'ANUNCIO_METODO', clave: `1:${primera}`, enviadoAt: hace(31) }];
  await anuncios.enviarDelDia({ ahora: AHORA });
  assert.equal(base.creados.length, 1);
  assert.match(base.creados[0].clave, /^2:/);
  assert.notEqual(base.creados[0].clave.split(':')[1], primera);
});

test('--ver no manda nada', async () => {
  reiniciar();
  base.usuarios = [usuario('u-1')];
  const r = await anuncios.enviarDelDia({ ahora: AHORA, soloVer: true });
  assert.equal(r.lista.length, 1);
  assert.equal(correos.length, 0);
  assert.equal(base.creados.length, 0);
});

test('cada oferta lleva su imagen de la web con texto alternativo; los informativos, ninguna', () => {
  const datos = {
    firstName: 'Ana',
    email: 'ana@example.com',
    baja: 'https://api.example.com/baja',
    resena: { nombre: 'Luis', oficio: '', comentario: 'Me ayudó mucho con el marco teórico.' },
    oferta: { precio: 110, normal: 159, url: null },
    whatsapp: null,
  };
  for (const pieza of OFERTAS) {
    const { html } = pieza.armar(datos);
    assert.match(html, new RegExp(`<img src="[^"]*/correos/${pieza.pieza}\\.jpg" alt="Método de Tesis a S/110, antes S/159"`));
  }
  for (const pieza of INFORMATIVOS) assert.doesNotMatch(pieza.armar(datos).html, /\/correos\//);
});
