'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

/**
 * Lo que Claude lee ANTES de decidir: las descripciones de `tools/list`.
 *
 * Una descripción no se ejecuta nunca, así que ninguna prueba de lógica la
 * cubre: se puede romper entera sin que falle un solo test. Y sin embargo es
 * lo único que decide si el tesista llega o no a las herramientas de apoyo.
 *
 * Aquí se monta el servidor con un `McpServer` de mentira que solo apunta lo
 * que se registra. No toca la base, no abre conexiones y no llama a ningún
 * servicio: `construirServidor` es síncrono y todo el trabajo real vive dentro
 * de los handlers, que estas pruebas no invocan.
 */

const ruta = require.resolve('@modelcontextprotocol/server');
const real = require('@modelcontextprotocol/server');

const registradas = new Map();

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
const { guiasDe } = require('../src/modules/mcp/mcp.guias');

const servidor = construirServidor({ productCode: 'METODO_DE_TESIS_HUMANIZADOR' });

/** La descripción tal y como sale en `tools/list`. */
const descripcion = (nombre) => registradas.get(nombre).description;

/**
 * La descripción y, detrás, la guía de uso, que llega con la primera respuesta
 * (ver `mcp.guias`). Para lo que el 17-dic-2026 pasó de la descripción a la guía.
 */
const descripcionYGuia = (nombre) => `${descripcion(nombre)}\n\n${guiasDe(servidor).get(nombre) ?? ''}`;

/** El JSON Schema de verdad: `fromJsonSchema` lo esconde tras un envoltorio. */
const esquema = (nombre) =>
  registradas.get(nombre).inputSchema['~standard'].jsonSchema.input();

// ── listar_capitulos ───────────────────────────────────────────────────────

test('listar_capitulos ya no se desaconseja a sí misma', () => {
  const d = descripcion('listar_capitulos');
  assert.ok(
    !/no hace falta/i.test(d),
    'la frase «si ya llamaste a mi_proyecto, no hace falta» la apagaba entera',
  );
});

test('listar_capitulos anuncia las herramientas de apoyo, no solo capítulos', () => {
  const d = descripcion('listar_capitulos');
  assert.match(d, /herramientas de apoyo/);
  assert.match(d, /capítulos/);
});

test('listar_capitulos dice que el catálogo es de esta licencia', () => {
  assert.match(descripcion('listar_capitulos'), /ESTA licencia/);
});

test('listar_capitulos reparte el papel con mi_proyecto', () => {
  const d = descripcion('listar_capitulos');
  assert.match(d, /mi_proyecto/, 'sin el reparto, se llama por costumbre');
  assert.match(d, /No en cada conversación/);
});

// ── redactar ───────────────────────────────────────────────────────────────

test('redactar conserva lo que ya decía del método', () => {
  const d = descripcion('redactar');
  assert.match(d, /método de Acosta \| IA & Research/);
  assert.match(d, /manda el mismo "sesion" en cada llamada del mismo hilo/);
});

test('redactar dice que también abre las herramientas de apoyo', () => {
  const d = descripcion('redactar');
  assert.match(d, /herramientas de apoyo/);
  assert.match(d, /mismo "capitulo"/, 'hay que decir POR DÓNDE se abren');
});

test('redactar desmiente que las herramientas esperen al final de la tesis', () => {
  assert.match(descripcion('redactar'), /NO esperan a que la tesis esté terminada/);
});

test('redactar nombra el insumo que dispara cada herramienta, no la frase', () => {
  const d = descripcion('redactar');
  assert.match(d, /informe de similitud/);
  assert.match(d, /suena a IA/);
});

test('redactar no hardcodea las claves de las herramientas', () => {
  const d = descripcion('redactar');
  for (const clave of ['bajar-similitud', 'humanizador-academico']) {
    assert.ok(!d.includes(clave), `${clave} debe venir del catálogo, no del texto`);
  }
});

test('redactar remite a listar_capitulos para el detalle', () => {
  assert.match(descripcion('redactar'), /listar_capitulos/);
});

// ── El parámetro que Claude rellena ────────────────────────────────────────

test('el parámetro capitulo de redactar admite herramientas de apoyo', () => {
  const d = esquema('redactar').properties.capitulo.description;
  assert.match(d, /herramienta de apoyo/);
  assert.match(d, /listar_capitulos/);
});

test('guardar_capitulo sigue hablando solo de capítulos', () => {
  const d = esquema('guardar_capitulo').properties.capitulo.description;
  assert.equal(d, 'Clave del capítulo, tal como aparece en listar_capitulos.');
});

// ── Que no se haya movido nada más ─────────────────────────────────────────

// ── Su Zotero ──────────────────────────────────────────────────────────────
//
// Con 580 fuentes traídas de su Zotero, el asistente le decía al tesista que
// no tenía acceso a Zotero: ninguna descripción lo nombraba, y la marca «de tu
// Zotero» solo aparecía DESPUÉS de buscar. Esto es lo que lo impide.

test('buscar_fuentes dice que busca también en el Zotero del tesista', () => {
  const d = descripcion('buscar_fuentes');
  assert.match(d, /SU ZOTERO/);
  assert.match(d, /no tienes acceso/, 'hay que desmentir el «no tengo acceso»');
  assert.match(d, /mis_fuentes/);
});

test('temaOriginal dice que sirve para buscar en su biblioteca, no solo fuera', () => {
  assert.match(esquema('buscar_fuentes').properties.temaOriginal.description, /SU biblioteca/);
});

test('mis_fuentes responde a quien pregunta por su Zotero', () => {
  const d = descripcion('mis_fuentes');
  assert.match(d, /SU ZOTERO/);
  assert.match(d, /SÍ TIENES ACCESO/);
  assert.match(d, /buscar_fuentes/, 'para un tema, que no pase páginas');
});

test('mis_fuentes no pide nada obligatorio: «entra a mi Zotero» no trae tema', () => {
  const e = esquema('mis_fuentes');
  assert.equal(e.required, undefined);
  assert.deepEqual(Object.keys(e.properties).sort(), ['actualizar', 'detalle', 'origen', 'pagina']);
});

test('mis_fuentes trae su Zotero en el momento en vez de mandarle a «Actualizar ahora»', () => {
  const d = descripcion('mis_fuentes');
  assert.match(d, /"actualizar": true/);
  assert.match(esquema('mis_fuentes').properties.actualizar.description, /acaba de añadir/);
});

test('anadir_a_mis_fuentes guarda libros por ISBN y no pide el PDF', () => {
  const d = descripcion('anadir_a_mis_fuentes');
  assert.match(d, /"isbns"/);
  assert.match(d, /NO hace falta su PDF/);
  const e = esquema('anadir_a_mis_fuentes');
  assert.ok(e.properties.isbns, 'acepta isbns');
  assert.ok(!(e.required ?? []).includes('dois'), 'dois ya no es obligatorio: un libro va solo con ISBN');
});

test('mis_fuentes sabe recibir la matriz de artículos del asesor', () => {
  assert.match(descripcion('mis_fuentes'), /MATRIZ[\s\S]*"detalle": true/);
});

test('ampliar_desde_mis_fuentes cuenta su Zotero entre las semillas', () => {
  assert.match(descripcion('ampliar_desde_mis_fuentes'), /Zotero/);
});

// ── R en la conversación ───────────────────────────────────────────────────

test('trabajar_en_r: Claude corre R, pregunta antes y cuida los datos', () => {
  const d = descripcion('trabajar_en_r');
  assert.match(d, /manejas TÚ/);
  assert.match(d, /PREGÚNTALE/);
  assert.match(d, /SUS DATOS SON PERSONALES/);
  assert.match(d, /enlace para que los suba/);
  assert.match(descripcionYGuia('trabajar_en_r'), /guardar_analisis/, 'las cifras se siguen guardando como siempre');
});

test('trabajar_en_r dice qué paquetes hay y cuáles no', () => {
  const d = descripcionYGuia('trabajar_en_r');
  for (const paquete of [
    'tidyverse',
    'psych',
    'lavaan',
    'car',
    'haven',
    'flextable',
    // Una por carrera: que Claude sepa que no es solo para psicología.
    'metafor',
    'survey',
    'plm',
    'vegan',
    'FactoMineR',
    'tidytext',
    'pwr',
  ]) {
    assert.match(d, new RegExp(paquete), paquete);
  }
  assert.match(d, /NO hay/, 'sin esto, Claude intenta library(DescTools) y falla');
  assert.match(d, /se recuerdan entre llamadas/);
});

test('trabajar_en_r arma el informe en Word con la estructura como ejemplo, no como molde', () => {
  const d = descripcion('trabajar_en_r');
  const g = descripcionYGuia('trabajar_en_r');
  assert.match(d, /INFORME EN WORD/);
  assert.match(g, /es un ejemplo: adáptala a su diseño/);
  assert.match(g, /\*\*Tabla 1\*\*/);
  assert.match(g, /!\[\]\(figura1\.png\)/);
  assert.match(g, /CADA CIFRA SALE DE LA CONSOLA/);

  const informe = esquema('trabajar_en_r').properties.informe;
  assert.deepEqual(informe.required, ['texto']);
  assert.ok(informe.properties.norma.enum.includes('apa'));
  assert.ok(informe.properties.norma.enum.includes('ieee'));
  assert.match(informe.properties.norma.description, /PREGÚNTASELA/);
});

test('trabajar_en_r no obliga a mandar nada: sin argumentos da el estado', () => {
  const e = esquema('trabajar_en_r');
  assert.equal(e.required, undefined);
  assert.deepEqual(Object.keys(e.properties).sort(), ['codigo', 'descargar', 'guia', 'informe', 'reiniciar', 'spss', 'subir']);
  assert.equal(e.additionalProperties, false);
});

test('ya no se manda al tesista a la página de análisis', () => {
  for (const nombre of ['ver_analisis', 'guardar_analisis']) {
    const d = descripcion(nombre);
    assert.doesNotMatch(d, /acostaresearch\.com\/analisis|Enviar a mi conector|página de análisis/);
    assert.match(d, /trabajar_en_r/);
  }
  assert.doesNotMatch(descripcion('guardar_analisis'), /NO EJECUTA R/);
});

// ── Citar el documento que subió ────────────────────────────────────────────

test('ver_mi_documento marca el orden: norma, leer, buscar, resumen, guardar, enlace', () => {
  const d = descripcion('ver_mi_documento');
  const g = descripcionYGuia('ver_mi_documento');
  assert.match(d, /cita mi documento/);
  assert.match(g, /guardar_avance/);
  for (const herramienta of ['mis_fuentes', 'buscar_fuentes', 'buscar_en_la_literatura', 'anadir_a_mis_fuentes', 'citar_mi_documento']) {
    assert.match(g, new RegExp(herramienta), herramienta);
  }
  assert.match(d, /enlace_del_word/, 'enlace_del_word');
  assert.match(g, /ANTES DE GUARDAR NADA/);
  assert.match(g, /NUNCA inventes/);
});

test('citar_mi_documento exige copiar el texto tal cual y el visto bueno', () => {
  const d = descripcion('citar_mi_documento');
  assert.match(d, /NO CAMBIES NI UNA PALABRA/);
  assert.match(d, /[FALTA FUENTE]/);
  assert.match(d, /visto bueno/);
  assert.deepEqual(Object.keys(esquema('citar_mi_documento').properties), ['parrafos']);
});

test('humanizar_mi_documento guarda por bloques sin reporte, o de una vez con el reporte de IA opcional', () => {
  const d = descripcion('humanizar_mi_documento');
  assert.match(d, /bloques de hasta 10 párrafos[\s\S]*modo elegido[\s\S]*solo lo que apruebe/);
  assert.match(d, /guardar seguido/);
  assert.match(d, /reporte de IA subido, lo marcado se guarda de una vez/);
  // 11-dic-2026: vuelve el reporte de IA, de Turnitin o de Huella, y es opcional.
  assert.match(descripcion('ver_lo_marcado'), /"reporte": "ia"[\s\S]*Turnitin o el de[\s\S]*Huella IA[\s\S]*DE UNA VEZ[\s\S]*opcional/);
  assert.match(descripcion('subir_mi_documento'), /REPORTE DE IA[\s\S]*Huella IA[\s\S]*OPCIONAL/);
  assert.match(descripcion('ver_lo_marcado'), /"todo"[\s\S]*ENTRADA POR DEFECTO/);
  assert.deepEqual(Object.keys(esquema('ver_lo_marcado').properties), ['reporte', 'capitulo', 'saltar', 'otroDocumento', 'insistir', 'sinMaterial']);
  assert.equal(esquema('ver_lo_marcado').properties.insistir.type, 'boolean');
  assert.equal(esquema('ver_lo_marcado').properties.sinMaterial.type, 'boolean');
  assert.match(esquema('ver_lo_marcado').properties.sinMaterial.description, /tesista.*pausa.*seguir sin material/);
  assert.deepEqual(esquema('ver_lo_marcado').required, ['reporte']);
  assert.match(d, /\[APARTE\]/);
  assert.match(d, /cifras/);
  assert.match(d, /enlace_del_word/);
  assert.deepEqual(Object.keys(esquema('humanizar_mi_documento').properties), ['parrafos', 'deshacer']);
  // Quien llega a humanizar no debe acabar editando una copia en el chat.
  assert.match(descripcion('ver_mi_documento'), /humanizar_mi_documento/);
  assert.match(descripcion('ver_mi_documento'), /python-docx/);
});

test('antes de citar o humanizar se pregunta si es el documento del servidor o uno nuevo', () => {
  assert.match(descripcion('ver_mi_documento'), /servidor[\s\S]*uno nuevo[\s\S]*subir_mi_documento/);
  assert.match(descripcion('humanizar_mi_documento'), /subir_mi_documento/);
  assert.match(descripcion('subir_mi_documento'), /sin escribir la dirección/);
  assert.deepEqual(Object.keys(esquema('subir_mi_documento').properties), []);
});

test('el esquema de TODAS las herramientas es uno que el servidor de verdad acepta', () => {
  /**
   * Por qué existe esta prueba.
   *
   * El 17 de septiembre de 2026 se registró «estructura_de_la_tesis» con un
   * JSON Schema crudo en vez de envolverlo en `fromJsonSchema`. El `McpServer`
   * de mentira de este archivo solo apunta lo que se registra, así que las 1151
   * pruebas pasaron en verde; el de verdad lanza «inputSchema must be a
   * Standard Schema» al registrar, y eso tumba el conector ENTERO: cada
   * petición MCP devolvía 500 y claude.ai no podía ni verificar el servidor.
   *
   * Se comprueba el envoltorio de todas, y no la que toque: el fallo no estaba
   * en una herramienta concreta, estaba en olvidarse de una función.
   */
  for (const [nombre, config] of registradas) {
    assert.ok(
      config.inputSchema?.['~standard']?.jsonSchema,
      `«${nombre}» no envuelve su inputSchema en fromJsonSchema: tumbaría el conector entero`,
    );
    // Y que el envoltorio sepa devolver su esquema, que es lo que se publica.
    assert.equal(typeof config.inputSchema['~standard'].jsonSchema.input(), 'object');
  }
});

test('siguen registradas las mismas 30 herramientas', () => {
  // 17 desde que existe «enlace_del_word»: el Word lo arma el servidor, en la
  // norma del proyecto, y Claude da el enlace en vez de fabricarlo él.
  // 18 desde «mis_fuentes»: ver su biblioteca y su Zotero sin tener un tema.
  // 19 desde «trabajar_en_r»: Claude corre el análisis en R en la conversación.
  // 21 desde «ver_mi_documento» y «citar_mi_documento»: citar el Word que subió.
  // 22 desde «formato_de_la_universidad»: el formato se sube desde un enlace de Claude.
  // 23 desde «humanizar_mi_documento»: el humanizador escribe en el Word que subió.
  // 24 desde «subir_mi_documento»: el Word se sube desde un enlace de Claude.
  // 25 desde «estructura_de_la_tesis»: los capítulos que numera su facultad.
  //    Es la única que NO tienen todos los productos: solo la tesis tiene
  //    reglamento de capítulos (ver la prueba del informe, más abajo).
  // 26 desde «analisis_cualitativo»: entrevistas codificadas y comprobadas.
  // 28 desde «reescribir_parrafos» y «ver_lo_marcado»: cambiar párrafos sueltos de
  //    un capítulo y trabajar solo lo que marcó un reporte de Turnitin.
  // 30 con la búsqueda de Scopus encendida: «buscar_en_scopus» y
  //    «guardar_de_scopus» solo se registran si el servidor tiene la clave.
  // 29 desde «buscar_tesis_peruanas» (8-dic-2026): ALICIA desde el conector.
  // 30 desde «ver_observaciones» (11-dic-2026): levantar las observaciones del asesor.
  const conScopus = require('../src/config/env').scopusApiEnabled;
  assert.equal(registradas.size, conScopus ? 32 : 30);
  for (const nombre of [
    'listar_capitulos',
    'mi_proyecto',
    'continuar',
    'ver_capitulo',
    'ver_analisis',
    'redactar',
    'enlace_del_word',
    'mis_fuentes',
    'trabajar_en_r',
    'ver_mi_documento',
    'citar_mi_documento',
    'humanizar_mi_documento',
    'subir_mi_documento',
    'estructura_de_la_tesis',
    'analisis_cualitativo',
    'reescribir_parrafos',
    'ver_lo_marcado',
    'ver_observaciones',
  ]) {
    assert.ok(registradas.has(nombre), `falta ${nombre}`);
  }
});

test('redactar mantiene sus parámetros y su obligatorio', () => {
  const e = esquema('redactar');
  assert.deepEqual(Object.keys(e.properties).sort(), [
    'capitulo',
    'mensaje',
    'paso',
    'referencia',
    'sesion',
    // 22-nov-2026: una licencia, un tema (ver `licensing/license.tema`).
    'tema',
  ]);
});

test('listar_capitulos sigue sin admitir argumentos', () => {
  const e = esquema('listar_capitulos');
  assert.deepEqual(e.properties, {});
  assert.equal(e.additionalProperties, false);
});

// ── Leer lo ya escrito y escribir figuras ──────────────────────────────────
//
// Sin «texto», la Discusión y las Conclusiones le pedían al tesista que pegara
// capítulos que ya estaban guardados. Y la marca de una figura va entre
// corchetes, que era justo lo que la descripción de guardar_capitulo prohibía.

test('ver_capitulo ofrece leer el texto guardado, por partes, y dice para qué', () => {
  const e = esquema('ver_capitulo');
  assert.deepEqual(Object.keys(e.properties).sort(), ['capitulo', 'desde', 'numerado', 'parte', 'texto']);
  assert.deepEqual(e.required, ['capitulo']);
  const d = descripcion('ver_capitulo');
  assert.match(d, /TEXTO GUARDADO/);
  assert.match(d, /Discusión/);
  assert.doesNotMatch(d, /No devuelve el texto/);
});

test('formato_de_la_universidad: Claude lo pregunta una vez y da el enlace, no lo copia a mano', () => {
  const d = descripcion('formato_de_la_universidad');
  assert.match(d, /PREGÚNTALE UNA VEZ/);
  assert.match(d, /tengo mi formato/);
  assert.match(d, /ENLACE/);
  assert.match(d, /no le armes un Word/);
  const e = esquema('formato_de_la_universidad');
  assert.equal(e.required, undefined, 'sin argumentos da el estado y el enlace');
  // `universidad`, `grado` y `formatoBiblioteca`: la biblioteca de formatos (28-oct).
  assert.deepEqual(Object.keys(e.properties).sort(), [
    'ajustes', 'formatoBiblioteca', 'grado', 'guia', 'quitar', 'universidad', 'usarNuestraPortada',
  ]);
});

/**
 * La biblioteca de formatos (28-oct): con la universidad, el servidor busca el
 * suyo antes de pedirle que lo suba.
 */
test('formato_de_la_universidad: en tesis busca primero en la biblioteca por su universidad', () => {
  const d = descripcionYGuia('formato_de_la_universidad');
  assert.match(d, /LA BIBLIOTECA/);
  assert.match(d, /llama con "universidad"/);
  assert.match(d, /PREGÚNTASELO primero/);
  assert.match(d, /"formatoBiblioteca"/);
  assert.deepEqual(esquema('formato_de_la_universidad').properties.grado.enum, ['pregrado', 'posgrado']);
});

/**
 * Las indicaciones de formato dichas en el chat las lee Claude y las aplica el
 * servidor. Antes Claude armaba una plantilla .docx en la conversación, que no
 * llegaba nunca al Word del tesista.
 */
test('formato_de_la_universidad: las indicaciones del chat van en "ajustes", no en un .docx armado ahí', () => {
  const d = descripcionYGuia('formato_de_la_universidad');
  assert.match(d, /AJUSTAR el formato con indicaciones/);
  assert.match(d, /llama con "ajustes"/);
  assert.match(d, /NO le armes un \.docx ni una plantilla en el chat/);
  assert.match(d, /SOLO lo que se pidió/);

  const ajustes = esquema('formato_de_la_universidad').properties.ajustes;
  assert.deepEqual(Object.keys(ajustes.properties).sort(), [
    'alineacion', 'espacioEntreParrafos', 'fuente', 'interlineado', 'margenes', 'papel', 'sangria', 'tamano',
    'titulos', 'titulosApa7', 'titulosEnNegro',
  ]);
});

/**
 * Quitar el formato solo se puede desde aquí, y mientras la descripción no lo
 * decía Claude mandaba al tesista a un recuadro del perfil que no existe, o le
 * decía «ya está quitado» sin haber llamado a nadie.
 */
test('formato_de_la_universidad: quitar y cambiar se hacen aquí, no en el panel', () => {
  const d = descripcion('formato_de_la_universidad');
  assert.match(d, /CAMBIAR o QUITAR/);
  assert.match(d, /NO lo mandes a su perfil ni al panel/);
  assert.match(d, /quita el formato de mi universidad/);
  assert.match(d, /llámala con quitar en verdadero/);
  assert.match(d, /NUNCA le digas que quedó quitado/);

  const quitar = esquema('formato_de_la_universidad').properties.quitar;
  assert.match(quitar.description, /ÚNICA forma de quitarlo/);
});

test('guardar_capitulo explica las figuras y ya no prohíbe su marca entre corchetes', () => {
  const d = esquema('guardar_capitulo').properties.texto.description;
  assert.match(d, /LAS FIGURAS/);
  assert.match(d, /\[Insertar aquí la Figura 1: nombre-del-archivo\.png\]/);
  assert.match(d, /solo valen las claves de cita, \[FALTA FUENTE\] y la marca de una figura/);
  assert.match(d, /LAS TABLAS/, 'lo de las tablas se queda');
});

/**
 * El Word se da EN LA CONVERSACIÓN, con «enlace_del_word».
 *
 * En el perfil de la web no hay ninguna descarga del documento ni ningún sitio
 * donde subirlo, pero varias descripciones seguían diciendo «desde su perfil».
 * Con eso Claude mandó a un autor a bajarse su artículo del perfil para volver
 * a subirlo y poder humanizarlo: un viaje imposible, porque esa página no
 * existe, y además innecesario, porque lo guardado con «guardar_capitulo» se
 * humaniza leyéndolo con «ver_capitulo» y volviéndolo a guardar.
 */
test('ninguna herramienta manda al perfil a descargar o a subir el documento', () => {
  for (const nombre of ['enlace_del_word', 'ver_mi_documento', 'subir_mi_documento', 'humanizar_mi_documento', 'guardar_capitulo', 'ver_capitulo']) {
    const d = descripcionYGuia(nombre);
    assert.ok(
      !/(desde|en) su perfil(?!( de la web)? no hay)/i.test(d),
      `«${nombre}» sigue mandando al perfil: allí no hay descarga ni subida`,
    );
  }
  assert.match(descripcion('enlace_del_word'), /EN LA CONVERSACIÓN/);
  assert.match(descripcion('enlace_del_word'), /no lo mandes allí ni al panel/);
});

test('lo guardado en el método se humaniza sin descargar ni volver a subir nada', () => {
  // Las dos puertas por las que Claude llega a humanizar tienen que separar el
  // documento del método del Word que el tesista subió por su cuenta.
  for (const nombre of ['ver_mi_documento', 'humanizar_mi_documento', 'subir_mi_documento']) {
    const d = descripcion(nombre);
    assert.match(d, /ver_capitulo/, `«${nombre}» no dice por dónde se lee lo guardado`);
    assert.match(d, /guardar_capitulo/, `«${nombre}» no dice dónde se vuelve a guardar`);
  }
  assert.match(descripcion('ver_mi_documento'), /NO ES EL DOCUMENTO DEL MÉTODO/);
  assert.match(descripcion('humanizar_mi_documento'), /SOLO PARA EL WORD SUBIDO/);
  assert.match(
    descripcion('subir_mi_documento'),
    /NUNCA le pidas que descargue su Word y lo vuelva a subir/,
  );
  // La otra mitad: desde el capítulo guardado se llega a humanizarlo.
  assert.match(descripcion('ver_capitulo'), /HUMANIZAR/);
  assert.match(descripcion('ver_capitulo'), /sin que tenga que descargar ni subir nada/);
});
