'use strict';

/**
 * El Word de quien subió como formato el que le devolvió su asesor.
 *
 * Es el caso del 30-nov-2026: la carátula traía un comentario y el Word salía
 * dañado; además perdía la segunda carátula, dejaba el asesor en blanco, ponía
 * la carrera donde iba el grado, añadía hojas de relleno, no incrustaba la
 * figura del avance, guardaba como Metodología la plantilla sin escribir y
 * repetía la matriz de consistencia.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const AdmZip = require('adm-zip');

const partesDePlantilla = require('../src/modules/projects/project.plantilla-partes');
const portadaAuto = require('../src/modules/projects/project.portada-auto');
const figurasDelAvance = require('../src/modules/projects/project.figuras-avance');
const { repartir } = require('../src/modules/projects/project.avance');
const { sinMatrizRepetida } = require('../src/modules/projects/project.matriz-repetida');
const { armar, titulosDeFiguras } = require('../src/modules/projects/project.docx');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** Otra imagen: los mismos bytes con una cola, que no cambia la firma ni las medidas. */
const OTRO_PNG = Buffer.concat([PNG, Buffer.from([1])]);

const linea = (texto) => `<w:p><w:r><w:t xml:space="preserve">${texto}</w:t></w:r></w:p>`;
const imagen = (id) => `<w:p><w:r><w:drawing><a:blip r:embed="${id}"/></w:drawing></w:r></w:p>`;
const SALTO = '<w:r><w:br w:type="page"/></w:r>';

function docx(cuerpo, imagenes = {}) {
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile(
    'word/document.xml',
    Buffer.from(
      `<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:a="urn:a"><w:body>${cuerpo}` +
        '<w:sectPr><w:pgMar w:top="1417" w:right="1701" w:bottom="1417" w:left="1701"/></w:sectPr></w:body></w:document>',
    ),
  );
  zip.addFile('word/styles.xml', Buffer.from(`<w:styles xmlns:w="${W}"></w:styles>`));
  const rels = Object.entries(imagenes).map(([id, bytes]) => {
    zip.addFile(`word/media/${id}.png`, bytes);
    return `<Relationship Id="${id}" Type="${R}/image" Target="media/${id}.png"/>`;
  });
  zip.addFile(
    'word/_rels/document.xml.rels',
    Buffer.from(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`),
  );
  return zip.toBuffer();
}

const COMENTADA =
  '<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>PARA OPTAR AL TITULO PROFESIONAL</w:t></w:r><w:commentRangeEnd w:id="0"/>' +
  '<w:r><w:rPr><w:rStyle w:val="Refdecomentario"/></w:rPr><w:commentReference w:id="0"/></w:r>' +
  '<w:r><w:t xml:space="preserve"> DE INGENIERO FORESTAL</w:t></w:r></w:p>';

const cuerpoDeCaratula = (asesor, grado) => [
  linea('FACULTAD DE INGENIERÍA'),
  linea('PRECIO DEL ORO Y PÉRDIDA DE BOSQUE EN UNA COMUNIDAD DE EJEMPLO'),
  linea('AUTOR: PERSONA DE EJEMPLO'),
  grado,
  linea(asesor),
];

/** Como la de la UNAMAD: el salto va en el párrafo de la primera línea de la segunda hoja. */
const DOS_CARATULAS = [
  linea('UNIVERSIDAD NACIONAL'),
  ...cuerpoDeCaratula('ASESOR:', COMENTADA),
  linea('Puerto Maldonado, 2026'),
  `<w:p>${SALTO}<w:r><w:t>UNIVERSIDAD NACIONAL</w:t></w:r></w:p>`,
  ...cuerpoDeCaratula('ASESOR: ASESOR DE EJEMPLO', linea('PARA OPTAR AL TITULO PROFESIONAL DE INGENIERO FORESTAL')),
  linea('Puerto Maldonado, 2026'),
  `<w:p>${SALTO}</w:p>`,
  linea('TEXTO AJENO DEL RESTO'),
].join('');

/** Lo que responde Gemini: solo ve los datos de las líneas que le llegan. */
const clasificar = async (lineas) => {
  const en = (texto) => lineas.find((l) => l.texto.includes(texto))?.linea;
  return [
    { campo: 'titulo', linea: en('PRECIO DEL ORO'), texto: 'PRECIO DEL ORO Y PÉRDIDA DE BOSQUE EN UNA COMUNIDAD DE EJEMPLO' },
    { campo: 'autor', linea: en('PERSONA'), texto: 'PERSONA DE EJEMPLO' },
    { campo: 'carrera', linea: en('OPTAR'), texto: 'INGENIERO FORESTAL' },
    { campo: 'anio', linea: en('2026'), texto: '2026' },
  ];
};

const DATOS = {
  tema: 'Mi tema de tesis',
  carrera: 'Ingeniería Forestal',
  universidad: 'Universidad Nacional',
  nombre: 'Ana Pérez Quispe',
  asesor: 'Luis Ramos Díaz',
  paginasDeTesis: true,
  capitulos: [{ titulo: 'Capítulo I · Problema', texto: 'El problema.' }],
};

const preparar = async (cuerpo, imagenes) =>
  // Por JSON, como se guarda de verdad.
  JSON.parse(
    JSON.stringify(await portadaAuto.prepararPortada(partesDePlantilla.extraer(docx(cuerpo, imagenes)), { clasificar })),
  );

const xmlDe = async (datos) => new AdmZip(await armar(datos)).readAsText('word/document.xml');
const textosDe = (xml) =>
  [...xml.matchAll(partesDePlantilla.PARRAFO_INTERIOR_RE)]
    .map((m) => m[0].replace(/<[^>]+>/g, '').trim())
    .filter(Boolean);
const antesDelIndice = (xml) => xml.slice(0, xml.indexOf('>Índice<'));

// ── 1. Los comentarios ─────────────────────────────────────────────────────

test('los comentarios de la carátula no se guardan con la plantilla', async () => {
  const partes = await preparar(DOS_CARATULAS);
  assert.doesNotMatch(JSON.stringify(partes), /w:comment/);
  assert.match(partes.portada.xml, /PARA OPTAR AL TITULO PROFESIONAL/, 'el texto comentado se queda');
});

test('una plantilla guardada antes, con sus marcas, tampoco las lleva al Word', async () => {
  const partes = await preparar(DOS_CARATULAS);
  partes.portada.xml += '<w:p><w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"></w:commentReference></w:r></w:p>';
  assert.doesNotMatch(await xmlDe({ ...DATOS, partes }), /w:comment/);
});

test('nuestros comentarios de pendientes siguen en el cuerpo', async () => {
  const partes = await preparar(DOS_CARATULAS);
  const capitulos = [{ titulo: 'Capítulo I · Problema', texto: 'Esto pasa [PENDIENTE: confirmar con el asesor la cifra de hogares de la comunidad].' }];
  const marcas = (xml) => (xml.match(/<w:commentReference\b/g) ?? []).length;
  assert.equal(marcas(await xmlDe({ ...DATOS, partes, capitulos })), marcas(await xmlDe({ ...DATOS, capitulos })));
});

// ── 2. La carátula ─────────────────────────────────────────────────────────

test('salen las dos carátulas, cada una en su hoja y con los datos del proyecto', async () => {
  const partes = await preparar(DOS_CARATULAS);
  assert.equal(partes.portada.hojas, 2);

  const xml = antesDelIndice(await xmlDe({ ...DATOS, partes }));
  const textos = textosDe(xml);
  for (const t of ['UNIVERSIDAD NACIONAL', DATOS.tema, 'AUTOR: Ana Pérez Quispe', 'ASESOR: Luis Ramos Díaz']) {
    assert.equal(textos.filter((x) => x === t).length, 2, t);
  }
  assert.equal(textos.filter((t) => t.endsWith('DE INGENIERO FORESTAL')).length, 2);
  assert.match(xml, /<w:pageBreakBefore\/>(?:(?!<\/w:p>)[^])*UNIVERSIDAD NACIONAL/);
  assert.doesNotMatch(JSON.stringify(partes) + xml, /DE EJEMPLO|TEXTO AJENO/, 'ni datos de ejemplo ni el resto del documento');
});

test('una segunda hoja que no es carátula no se copia', async () => {
  const unaSola = [
    linea('UNIVERSIDAD NACIONAL'),
    ...cuerpoDeCaratula('ASESOR:', COMENTADA),
    linea('Puerto Maldonado, 2026'),
    `<w:p>${SALTO}<w:r><w:t>UNIVERSIDAD NACIONAL</w:t></w:r></w:p>`,
    ...['Dedicatoria', 'A mi familia', 'por su apoyo', 'de siempre'].map(linea),
    `<w:p>${SALTO}</w:p>`,
  ].join('');
  const partes = await preparar(unaSola);
  assert.equal(partes.portada.hojas, undefined);
  assert.doesNotMatch(JSON.stringify(partes), /mi familia/);
});

test('si en la segunda no se puede marcar un dato, solo va la primera', async () => {
  const partes = await preparar(DOS_CARATULAS.replace(/AUTOR: PERSONA DE EJEMPLO(?![^]*AUTOR: PERSONA)/, 'Presentada por OTRA PERSONA'));
  assert.equal(partes.portada.hojas, undefined);
  assert.doesNotMatch(JSON.stringify(partes), /OTRA PERSONA/);
});

test('si la segunda trae una línea distinta sin reconocer, solo va la primera', async () => {
  const conCoasesor = DOS_CARATULAS.replace(
    linea('ASESOR: ASESOR DE EJEMPLO'),
    linea('ASESOR: ASESOR DE EJEMPLO') + linea('COASESORA: María Otra Persona'),
  );
  const partes = await preparar(conCoasesor);
  assert.equal(partes.portada.hojas, undefined);
  assert.doesNotMatch(JSON.stringify(partes), /Otra Persona/);
});

test('ninguna de las dos carátulas lleva nuestro número de página', async () => {
  const xml = await xmlDe({ ...DATOS, partes: await preparar(DOS_CARATULAS) });
  const [deLaPortada] = xml.match(/<w:sectPr\b[^]*?<\/w:sectPr>/);
  assert.ok(xml.indexOf('<w:sectPr') < xml.indexOf('>Índice<'), 'la portada va en su sección');
  assert.doesNotMatch(deLaPortada, /footerReference|headerReference/);
});

test('las notas al pie de la carátula tampoco viajan sin su nota', async () => {
  const conNota = DOS_CARATULAS.replace(
    '<w:t>PARA OPTAR AL TITULO PROFESIONAL</w:t></w:r>',
    '<w:t>PARA OPTAR AL TITULO PROFESIONAL</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r>',
  );
  assert.doesNotMatch(JSON.stringify(await preparar(conNota)), /footnoteReference/);
});

test('la segunda carátula lleva su propio logo', async () => {
  const conLogos = DOS_CARATULAS
    .replace(linea('FACULTAD DE INGENIERÍA'), linea('FACULTAD DE INGENIERÍA') + imagen('rId1'))
    .replace(/(UNIVERSIDAD NACIONAL<\/w:t><\/w:r><\/w:p>)(?![^]*UNIVERSIDAD NACIONAL)/, `$1${imagen('rId2')}`);
  const partes = await preparar(conLogos, { rId1: PNG, rId2: OTRO_PNG });
  assert.equal(partes.portada.rels.length, 2);
  assert.equal(Object.keys(partes.medios).length, 2);
});

test('«ASESOR:» vacío se llena solo si debajo no hay ya un nombre', async () => {
  const con = (xml) => ({ portada: { xml, rels: [], espacios: {} }, medios: {}, encabezados: {}, pies: {} });
  const textos = async (...lineas) =>
    textosDe(antesDelIndice(await xmlDe({ ...DATOS, partes: con(lineas.map(linea).join('')) })));

  assert.ok((await textos('{{TITULO}}', 'ASESOR: ', 'Lima, 2026')).includes('ASESOR: Luis Ramos Díaz'));
  assert.ok((await textos('{{TITULO}}', 'ASESOR:', 'Dr. Otro Nombre', 'Lima, 2026')).includes('ASESOR:'));
  const marcado = await textos('{{TITULO}}', 'ASESOR:', '{{ASESOR}}', 'Lima, 2026');
  assert.equal(marcado.filter((t) => t.includes('Luis Ramos')).length, 1);
});

test('el grado de ingeniero no se cambia por el nombre de la carrera', () => {
  const llenar = (marca, carrera) =>
    partesDePlantilla.rellenarMarcas(linea(`DE {{${marca}}}`), { carrera }).replace(/<[^>]+>/g, '');

  assert.equal(llenar('CARRERA|INGENIERO FORESTAL', 'Ingeniería Forestal'), 'DE INGENIERO FORESTAL');
  assert.equal(llenar('CARRERA|INGENIERO FORESTAL', 'Ingeniería de Minas'), 'DE INGENIERO DE MINAS');
  assert.equal(llenar('CARRERA|INGENIERA FORESTAL', 'Ingeniería Química'), 'DE INGENIERA QUÍMICA');
  // «INGENIERO QUÍMICA» no existe: como antes.
  assert.equal(llenar('CARRERA|INGENIERO FORESTAL', 'Ingeniería Química'), 'DE Ingeniería Química');
  assert.equal(llenar('GRADO|Ingeniera de Sistemas', 'Ingeniería de Sistemas'), 'DE Ingeniera de Sistemas');
  assert.equal(llenar('CARRERA|INGENIERO CIVIL', 'Ingeniería Industrial & Comercial'), 'DE INGENIERO INDUSTRIAL &amp; COMERCIAL');
  // Lo de siempre, igual.
  assert.equal(llenar('CARRERA|Psicología', 'Enfermería'), 'DE Enfermería');
  assert.equal(llenar('CARRERA|Sistemas', 'Ingeniería Civil'), 'DE Ingeniería Civil');
  assert.equal(llenar('GRADO|Licenciada en psicología', 'Educación'), 'DE Licenciada en Educación');
  assert.equal(llenar('GRADO|Ingeniero Civil', 'Maestría en Gestión'), 'DE Maestría en Gestión');
});

test('si la marca es la línea entera, lo de delante no se pierde y solo cambia el título', () => {
  const llenar = (linea, carrera, marca = 'GRADO') =>
    partesDePlantilla
      .rellenarMarcas(`<w:p><w:r><w:t>{{${marca}|${linea}}}</w:t></w:r></w:p>`, { carrera })
      .replace(/<[^>]+>/g, '');
  const OPTAR = 'PARA OPTAR AL TITULO PROFESIONAL DE';
  const FORESTAL = `${OPTAR} INGENIERO FORESTAL Y MEDIO AMBIENTE`;

  for (const [linea, carrera, sale] of [
    // La misma carrera: tal cual.
    [FORESTAL, 'Ingeniería Forestal y Medio Ambiente', FORESTAL],
    ['PARA OPTAR EL TÍTULO PROFESIONAL DE CONTADOR PÚBLICO', 'Contabilidad y Finanzas', 'PARA OPTAR EL TÍTULO PROFESIONAL DE CONTADOR PÚBLICO'],
    ['Para optar el Grado de Maestro en Salud Pública', 'Maestría en Salud Pública', 'Para optar el Grado de Maestro en Salud Pública'],
    [`${OPTAR} LICENCIADO/A EN PSICOLOGÍA`, 'Psicología', `${OPTAR} LICENCIADO/A EN PSICOLOGÍA`],
    // Otra: solo cambia la carrera, en las mismas mayúsculas.
    [FORESTAL, 'Administración', `${OPTAR} ADMINISTRACIÓN`],
    [FORESTAL, 'Ingeniería de Minas', `${OPTAR} INGENIERO DE MINAS`],
    [FORESTAL, 'Ingeniería Química', `${OPTAR} INGENIERÍA QUÍMICA`],
    [`${OPTAR} LICENCIADO/A EN PSICOLOGÍA`, 'Educación Inicial', `${OPTAR} LICENCIADO/A EN EDUCACIÓN INICIAL`],
    ['Tesis para optar el título profesional de Licenciada en Psicología', 'Enfermería', 'Tesis para optar el título profesional de Licenciada en Enfermería'],
    ['Para optar el título profesional de Abogado', 'Psicología', 'Para optar el título profesional de Psicología'],
    ['Trabajo para optar el Grado de Bachiller en: Negocios', 'Turismo & Hotelería', 'Trabajo para optar el Grado de Bachiller en Turismo &amp; Hotelería'],
    ['Para optar el Grado Académico de Doctor en Educación', 'Doctorado en Derecho', 'Para optar el Grado Académico de Doctor en Derecho'],
    // Otro nivel: la carrera entera, como siempre.
    ['Para optar el título profesional de Licenciada en Educación', 'Maestría en Educación', 'Para optar el título profesional de Maestría en Educación'],
    // Magíster y maestría son el mismo nivel.
    ['Para optar el Grado Académico de Magíster en Educación', 'Maestría en Salud Pública', 'Para optar el Grado Académico de Magíster en Salud Pública'],
    ['GRADO ACADÉMICO DE:Maestra en Derecho Penal', 'Maestría en Educación', 'GRADO ACADÉMICO DE:Maestra en Educación'],
    // El título sigue en la línea de abajo: esta no se toca.
    ['PARA OPTAR EL GRADO ACADÉMICO DE MAESTRO EN:', 'Derecho', 'PARA OPTAR EL GRADO ACADÉMICO DE MAESTRO EN:'],
    ['PARA OBTENER EL TÍTULO DE PROFESIONAL TÉCNICO EN', 'Derecho', 'PARA OBTENER EL TÍTULO DE PROFESIONAL TÉCNICO EN'],
    ['Para optar al Título de Segunda Especialidad Profesional', 'Derecho', 'Para optar al Título de Segunda Especialidad Profesional'],
    // Sin título en la línea, o por llenar.
    ['Tesis para optar al título profesional de:', 'Derecho', 'Tesis para optar al título profesional de:'],
    ['Para optar', 'Derecho', 'Para optar'],
    [`${OPTAR} ……`, 'Derecho', `${OPTAR} Derecho`],
  ]) {
    assert.equal(llenar(linea, carrera), sale);
  }
  assert.equal(llenar(FORESTAL, 'Ingeniería Forestal y Medio Ambiente', 'CARRERA'), FORESTAL);
  assert.equal(llenar(FORESTAL, ''), FORESTAL, 'sin carrera, lo de la plantilla');
});

// ── 3. Las hojas de relleno ────────────────────────────────────────────────

test('con la carátula de su facultad no salen jurado, dedicatoria ni agradecimientos', async () => {
  const con = textosDe(antesDelIndice(await xmlDe({ ...DATOS, partes: await preparar(DOS_CARATULAS) })));
  const sin = textosDe(antesDelIndice(await xmlDe(DATOS)));
  for (const t of ['Jurado evaluador', 'Dedicatoria', 'Agradecimientos', 'Texto.']) {
    assert.ok(!con.includes(t), `con su carátula, sin «${t}»`);
    assert.ok(sin.includes(t), `con la nuestra sigue «${t}»`);
  }
});

// ── 4. Las figuras del avance ──────────────────────────────────────────────

const titulos = (cuerpo, imagenes) => figurasDelAvance.extraer(docx(cuerpo, imagenes)).map((f) => [f.titulo, f.bytes.length]);
const DOS = { rId1: PNG, rId2: OTRO_PNG };

test('saca la figura con el rótulo encima, debajo o en dos líneas', () => {
  const A = ['Precio del oro', PNG.length];
  const B = ['Bosque perdido', OTRO_PNG.length];
  const encima = linea('Figura 1. Precio del oro') + imagen('rId1') + linea('Figura 2. Bosque perdido') + imagen('rId2');
  const debajo = imagen('rId1') + linea('Figura 1. Precio del oro') + imagen('rId2') + linea('Figura 2. Bosque perdido');
  const apa = linea('Figura 1') + linea('Precio del oro') + imagen('rId1');

  assert.deepEqual(titulos(encima, DOS), [A, B]);
  assert.deepEqual(titulos(debajo, DOS), [A, B], 'la imagen de cada una, no la de la siguiente');
  assert.deepEqual(titulos(apa, DOS), [A]);
});

test('ante la duda no toma ninguna: entre dos imágenes, sin imagen, repetida o que no es PNG', () => {
  const dudosa = imagen('rId1') + linea('Figura 1. Precio del oro') + imagen('rId2');
  assert.deepEqual(titulos(dudosa, DOS), []);
  assert.deepEqual(titulos(linea('Figura 1. Precio') + linea('Un párrafo.') + imagen('rId1'), DOS), []);
  const repetida = linea('Figura 1. Precio') + imagen('rId1') + linea('Figura 2. Precio') + imagen('rId2');
  assert.deepEqual(titulos(repetida, DOS), []);
  assert.deepEqual(titulos(linea('Figura 1. Precio') + imagen('rId1'), { rId1: Buffer.from('no es un png') }), []);
  assert.deepEqual(figurasDelAvance.extraer(Buffer.from('esto no es un Word')), []);
});

const GRAFICO = '<w:p><w:r><w:drawing><c:chart r:id="rId9"/></w:drawing></w:r></w:p>';
const TABLA = `<w:tbl><w:tr><w:tc>${imagen('rId1')}</w:tc></w:tr></w:tbl>`;

test('el rótulo de un gráfico de Excel o de una figura en tabla no toma la imagen siguiente', () => {
  const B = ['Bosque', OTRO_PNG.length];
  const debajo = GRAFICO + linea('Figura 1. Ventas') + imagen('rId2') + linea('Figura 2. Bosque');
  assert.deepEqual(titulos(debajo, DOS), [B]);

  const tres = { ...DOS, rId3: Buffer.concat([PNG, Buffer.from([1, 2])]) };
  const seguidas = GRAFICO + linea('Figura 1. Ventas') + imagen('rId2') + linea('Figura 2. Bosque') + imagen('rId3') + linea('Figura 3. Minas');
  assert.ok(!titulos(seguidas, tres).some(([t]) => t === 'Ventas'));

  assert.deepEqual(titulos(linea('Figura 1. Ventas') + TABLA + imagen('rId2'), DOS), []);
});

test('una imagen recortada o girada no se usa: enseñaría lo que el tesista tapó', () => {
  const con = (extra) =>
    linea('Figura 1. Captura') +
    `<w:p><w:r><w:drawing><a:blip r:embed="rId1"/>${extra}</w:drawing></w:r></w:p>`;
  for (const editada of ['<a:srcRect t="19658"/>', '<a:srcRect l="0" r="20604"/>', '<a:xfrm rot="5400000"/>', '<a:xfrm flipH="1"/>']) {
    assert.deepEqual(titulos(con(editada), DOS), [], editada);
  }
  for (const entera of ['<a:srcRect/>', '<a:srcRect l="0" t="0"/>', '<a:xfrm rot="0"/>', '<a:xfrm/>']) {
    assert.equal(titulos(con(entera), DOS).length, 1, entera);
  }
});

test('una frase que empieza por «Figura 1 muestra…» no es un rótulo', () => {
  assert.deepEqual(titulos(linea('Figura 1 muestra el precio del oro.') + imagen('rId1'), DOS), []);
  assert.deepEqual(titulos(linea('Figura 1 Precio del oro') + imagen('rId1'), DOS), [['Precio del oro', PNG.length]]);
});

test('la figura se busca por su título, porque el nombre lo inventa Claude', () => {
  const capitulo =
    '**Figura 1**\n*Cotización mensual del oro, 2019-2025 (US$ por onza troy)*\n[Insertar aquí la Figura 1: figura1-cotizacion-oro.png]';
  const titulo = titulosDeFiguras(capitulo).get('figura1-cotizacion-oro.png');
  const lista = [{ titulo: 'Cotización mensual del oro, 2019-2025 (US$ por onza troy).', archivo: 'avance-1.png' }];

  assert.equal(figurasDelAvance.archivoDe(lista, titulo), 'avance-1.png');
  assert.equal(figurasDelAvance.archivoDe(lista, 'Cotización mensual del oro'), null, 'parecido no basta');
  assert.equal(figurasDelAvance.archivoDe(null, titulo), null);
  assert.equal(figurasDelAvance.archivoDe(lista, undefined), null);
});

// ── 5. La plantilla sin escribir y la matriz repetida ──────────────────────

const p = (texto, nivel = null) => ({ texto, nivel, enTabla: false, referencias: false });
const CATALOGO = ['marco-teorico', 'metodologia'].map((code) => ({ code, displayName: code }));
const fases = (...parrafos) => [...repartir(parrafos, { catalogo: CATALOGO, tipo: 'tesis' }).porFase.keys()];

test('un capítulo que solo es la plantilla de su facultad no se guarda', () => {
  assert.deepEqual(
    fases(
      p('CAPÍTULO III: METODOLOGÍA', 1),
      p('3.1. Tipo de estudio'), p('…...'),
      p('3.2. Diseño de estudio'), p('……..'),
      p('3.5.1. Pretratamiento'), p('Todos los datos se sistematizarán en una hoja de cálculo de Microsoft 365.'),
      p('3.6. Recursos'), p('………'),
    ),
    [],
  );
});

test('un capítulo corto de verdad se guarda, y uno escrito con algún hueco también', () => {
  assert.deepEqual(fases(p('METODOLOGÍA', 1), p('El enfoque es cuantitativo…')), ['metodologia']);
  const largo = 'El estudio tiene un enfoque cuantitativo y analiza series mensuales del precio. '.repeat(5);
  assert.deepEqual(fases(p('METODOLOGÍA', 1), p(largo), p('3.6. Recursos'), p('……'), p('______')), ['metodologia']);
});

test('un capítulo escrito en párrafos numerados no se pierde por tener huecos', () => {
  const escrito = [
    '1. La población estuvo formada por 120 estudiantes de quinto de secundaria de una institución pública de Puerto Maldonado.',
    '2. La muestra se calculó con la fórmula de población finita y quedó en 92 estudiantes elegidos al azar en sus aulas.',
    '3. Los datos se recogieron con un cuestionario de veinte preguntas validado por tres expertos.',
  ];
  assert.deepEqual(fases(p('METODOLOGÍA', 1), ...escrito.map((t) => p(t)), p('……'), p('……')), ['metodologia']);
});

const FILAS =
  '| Problemas | Objetivos |\n|---|---|\n| ¿Qué relación existe entre el precio del oro y la pérdida de bosque en la comunidad? | Determinar la relación entre el precio del oro y la pérdida de bosque en la comunidad |';
const capitulo = (apartado, resto = '## 1.1 Problema\n\nEl problema.') => ({
  titulo: 'Capítulo I',
  texto: `${resto}\n\n## Matriz de consistencia\n\n${apartado}\n\n## 1.9 Ética\n\nLa ética.`,
});

test('la matriz que está en el capítulo y en el anexo queda solo en el anexo', () => {
  const anexo = [{ titulo: 'Anexo 1. Matriz de consistencia', texto: `**Tabla 6**\n\n${FILAS}` }];
  const [nuevo] = sinMatrizRepetida([capitulo(`**Tabla 2**\n\n${FILAS}`)], anexo);
  assert.equal(nuevo.texto.replace(/\n+/g, '\n'), '## 1.1 Problema\nEl problema.\n## 1.9 Ética\nLa ética.');
});

test('se quedan las dos si son distintas, si otro apartado cita la tabla o si no hay anexo', () => {
  const original = capitulo(`**Tabla 2**\n\n${FILAS}`);
  const anexo = (texto) => [{ titulo: 'Anexo 1. Matriz de consistencia', texto }];

  assert.equal(sinMatrizRepetida([original], [])[0], original);
  assert.equal(sinMatrizRepetida([original], anexo('| Otra | matriz |\n|---|---|\n| con hipótesis nuevas | y variables diferentes |'))[0], original);
  const conAlgoMas = { ...original, texto: original.texto.replace('## Matriz', '## Operacionalización y matriz') };
  assert.equal(sinMatrizRepetida([conAlgoMas], anexo(FILAS))[0], conAlgoMas);
  const conTexto = capitulo(`**Tabla 2**\n\n${FILAS}\n\n${'Explicación propia del tesista. '.repeat(30)}`);
  assert.equal(sinMatrizRepetida([conTexto], anexo(FILAS))[0], conTexto);
  for (const mencion of ['Como muestra la Tabla 2, hay relación.', 'Véanse las Tablas 1 a 3.']) {
    const citado = capitulo(`**Tabla 2**\n\n${FILAS}`, `## 1.1 Problema\n\n${mencion}`);
    assert.equal(sinMatrizRepetida([citado], anexo(FILAS))[0], citado, mencion);
  }
});
