'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { porIsbn, limpiarIsbn, autorDeOpenLibrary, CLASICOS } = require('../src/modules/references/isbn.client');

test('limpiarIsbn acepta guiones, el prefijo y el ISBN-10, y lo deja en 13', () => {
  assert.equal(limpiarIsbn('978-958-699-128-5'), '9789586991285');
  assert.equal(limpiarIsbn('ISBN: 978 1 5063 8670 6'), '9781506386706');
  assert.equal(limpiarIsbn('047116240X'), '9780471162407');
});

test('limpiarIsbn rechaza un ISBN con un dígito cambiado: daría la ficha de otro libro', () => {
  assert.equal(limpiarIsbn('9789586991286'), null);
  assert.equal(limpiarIsbn('0471162401'), null);
  assert.equal(limpiarIsbn('10.1016/j.joi.2017.08.007'), null);
});

test('los ISBN de la lista de clásicos son válidos', () => {
  for (const isbn of Object.keys(CLASICOS)) {
    assert.equal(limpiarIsbn(isbn), isbn, isbn);
    assert.ok(CLASICOS[isbn].authors, `${isbn} lleva autor`);
    assert.ok(CLASICOS[isbn].year, `${isbn} lleva año`);
  }
});

test('un clásico sale de la lista revisada, sin preguntar al catálogo', async () => {
  const fetchDeVerdad = global.fetch;
  global.fetch = () => assert.fail('no debía llamar a la red');
  try {
    const r = await porIsbn('978-958-762-876-0');
    assert.equal(r.ficha.authors, 'Ñaupas, H.; Valdivia, M. R.; Palacios, J. J.; Romero, H. E.');
    assert.equal(r.ficha.itemType, 'book');
    assert.equal(r.ficha.year, 2018);
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('un libro que el catálogo trae sin autor no se guarda', async () => {
  const fetchDeVerdad = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ 'ISBN:9788448156176': { title: 'Un libro sin autor', publish_date: '2010' } }),
  });
  try {
    const r = await porIsbn('9788448156176');
    assert.equal(r.ficha, undefined);
    assert.equal(r.motivo, 'sinAutor');
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('un libro del catálogo con autor sale con apellido e inicial y su año', async () => {
  const fetchDeVerdad = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      'ISBN:9788448156176': {
        title: 'Estadística',
        subtitle: 'para todos',
        authors: [{ name: 'Juan Pérez' }],
        publishers: [{ name: 'Editorial X' }],
        publish_date: 'March 2015',
      },
    }),
  });
  try {
    const r = await porIsbn('9788448156176');
    assert.equal(r.ficha.title, 'Estadística: para todos');
    assert.equal(r.ficha.authors, 'Pérez, J.');
    assert.equal(r.delCatalogo, true, 'se marca para enseñársela');
    assert.equal(r.ficha.year, 2015);
    assert.equal(r.ficha.source, 'Editorial X');
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('si Open Library corta la conexión, se reintenta una vez', async () => {
  const fetchDeVerdad = global.fetch;
  let llamadas = 0;
  global.fetch = async () => {
    llamadas += 1;
    if (llamadas === 1) throw new TypeError('fetch failed: read ECONNRESET');
    return {
      ok: true,
      json: async () => ({ 'ISBN:9788448156176': { title: 'Estadística', authors: [{ name: 'Juan Pérez' }] } }),
    };
  };
  try {
    const r = await porIsbn('9788448156176');
    assert.equal(llamadas, 2);
    assert.equal(r.ficha.authors, 'Pérez, J.');
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('si Open Library no contesta, el motivo es sinRespuesta y no desconocido', async () => {
  const fetchDeVerdad = global.fetch;
  global.fetch = async () => {
    throw new TypeError('fetch failed: read ECONNRESET');
  };
  try {
    assert.equal((await porIsbn('9788448156176')).motivo, 'sinRespuesta');
    global.fetch = async () => ({ ok: false, status: 503 });
    assert.equal((await porIsbn('9788448156176')).motivo, 'sinRespuesta');
    global.fetch = async () => ({ ok: false, status: 404 });
    assert.equal((await porIsbn('9788448156176')).motivo, 'desconocido');
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('con consultarCatalogo falso no se llama a la red, pero los clásicos salen igual', async () => {
  const fetchDeVerdad = global.fetch;
  global.fetch = () => assert.fail('no debía llamar a la red');
  try {
    assert.equal((await porIsbn('9788448156176', { consultarCatalogo: false })).motivo, 'sinRespuesta');
    assert.ok((await porIsbn('9781506386706', { consultarCatalogo: false })).ficha);
  } finally {
    global.fetch = fetchDeVerdad;
  }
});

test('autorDeOpenLibrary entiende las formas que trae Open Library', () => {
  assert.equal(autorDeOpenLibrary('Mendoza, Christian P.'), 'Mendoza, C.');
  assert.equal(autorDeOpenLibrary('Platón'), 'Platón');
  assert.equal(autorDeOpenLibrary('John W. Creswell'), 'Creswell, J. W.');
  assert.equal(autorDeOpenLibrary('Humberto Ñaupas Paitán'), 'Ñaupas Paitán, H.');
  // Dos personas en un solo nombre (Hernández-Sampieri, 6.ª ed., 6-dic-2026).
  assert.equal(
    autorDeOpenLibrary('Roberto Hernández Sampieri, Carlos Fernández Collado'),
    'Hernández Sampieri, R.; Fernández Collado, C.',
  );
});
