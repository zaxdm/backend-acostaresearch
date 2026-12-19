'use strict';

/**
 * La memoria del proyecto del tesista.
 *
 * El conector respondía y olvidaba. Cada conversación empezaba de cero, y el
 * tesista volvía a contar su tema, sus objetivos y su metodología; si abría un
 * chat nuevo, había perdido el hilo. Esto es lo que hace que «sigue con mi
 * tesis» signifique algo.
 *
 * Lo que se guarda es lo ACORDADO, no el texto. Dos o tres frases por capítulo:
 * qué quedó decidido. El documento es otra etapa y otro problema, y confundir
 * las dos cosas convertiría esto en un almacén de párrafos que nadie relee.
 */

const logger = require('../../config/logger');
const projectRepository = require('./project.repository');
const almacen = require('./project.storage');
const secciones = require('./project.secciones');
const documento = require('./project.docx');
const env = require('../../config/env');
const normas = require('./project.normas');
const paises = require('./project.pais');
const wordPool = require('../../lib/wordPool');
const zoteroCampos = require('./project.zotero-campos');
const descarga = require('./project.descarga');
const zoteroRepository = require('../zotero/biblioteca.repository');
const mendeleyRepository = require('../mendeley/mendeley.repository');
const citas = require('./project.citas');
const bibtex = require('./project.bibtex');
const etapas = require('./project.etapas');
const { enSerie } = require('../../shared/utils/enSerie');

/**
 * Lo que lee el proyecto, lo fusiona y lo vuelve a escribir va de uno en uno por
 * proyecto. Claude llama a varias herramientas a la vez, y dos que fusionaran lo
 * mismo leían las dos lo de antes: la segunda borraba lo de la primera.
 */
const claveDeProyecto = ({ userId, productCode }) => `proyecto:${userId}:${productCode}`;
const bloques = require('./project.bloques');
const { cuantasLineas, resumenDeAnalisis, bloqueDeAnalisis, tramoDeAnalisis } = require('./project.analisis-presentacion');
const evidencia = require('./project.evidencia');
const verificacion = require('./project.verificacion');
const cifras = require('./project.cifras');
const plantilla = require('./project.plantilla');
const partesDePlantilla = require('./project.plantilla-partes');
const plantillaAjustes = require('./project.plantilla-ajustes');
const portadaAuto = require('./project.portada-auto');
const figurasDelAvance = require('./project.figuras-avance');
const auditoria = require('./project.auditoria');
const documentoService = require('./documento.service');
const avanceService = require('./avance.service');
const skillService = require('../skills/skill.service');
const referenceService = require('../references/reference.service');
const { guardarAvanceSchema, guardarCapituloSchema } = require('./project.schema');
const { fusionarFicha, lineasDeFicha, esDeEmpresa, NOMBRE_DE_TIPO } = require('./project.ficha-informe');
const { perfilDe, esTesisDelMetodo, verificaCitas } = require('../productos/producto.perfil');
const { lineaDeMaterial } = require('./project.material');
const esquemaDeCapitulos = require('./project.esquema');

/** Cómo se ve cada estado en el texto que recibe el asistente. */
const MARCAS = {
  LISTO: '[hecho]',
  EN_CURSO: '[en curso]',
  PENDIENTE: '[pendiente]',
};

/** El ancho de la marca más larga, para que la columna de títulos cuadre. */
const ANCHO_MARCA = Math.max(...Object.values(MARCAS).map((m) => m.length));

/**
 * Un número con sus puntos de millar.
 *
 * A mano y no con `toLocaleString`: el formato tiene que ser el mismo en el
 * servidor y en las pruebas, y eso depende de qué datos de idioma traiga
 * compilado el Node que haya en cada sitio.
 */
function conMiles(numero) {
  return String(numero).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/**
 * El capítulo donde se reportan los resultados, en cada método.
 *
 * Es donde cae el análisis que llega de la página de R: el tesista no elige
 * capítulo, porque solo hay uno donde tiene sentido. Se busca en el catálogo del
 * producto en vez de casar producto y clave a mano, para que un método nuevo
 * que use cualquiera de las dos funcione sin tocar esto.
 */
const CAPITULOS_DE_RESULTADOS = ['analisis-datos-rstudio', 'articulo-fase5-resultados', 'tsp-fase4-resultados'];

async function capituloDeResultados(productCode) {
  const catalogo = await skillService.listCatalog(productCode);
  const claves = new Set(catalogo.map((skill) => skill.code));
  return CAPITULOS_DE_RESULTADOS.find((clave) => claves.has(clave)) ?? null;
}

/**
 * Donde cae el análisis de una sesión con un exporte bibliográfico: la skill
 * del mapeo, no el capítulo de resultados.
 *
 * La sesión de R es una por proyecto. Si el mapeo se guardara en resultados,
 * el tesista que ya analizó su matriz perdería el registro de ese análisis
 * —el que leen ver_analisis y el repaso— al abrir el mapeo para sus
 * antecedentes. Sin skill de mapeo en su método, no se guarda: lo ejecutado
 * sigue en la sesión.
 */
const CAPITULOS_DE_MAPEO = ['mapeo-bibliometrico', 'articulo-fase3b-mapeo-bibliometrico'];

async function capituloDeMapeo(productCode) {
  const catalogo = await skillService.listCatalog(productCode);
  const claves = new Set(catalogo.map((skill) => skill.code));
  return CAPITULOS_DE_MAPEO.find((clave) => claves.has(clave)) ?? null;
}

/**
 * El aviso de que hay un análisis que el asistente todavía no ha leído.
 *
 * Guardado no sirve de nada si Claude no se entera, y no se va a enterar solo:
 * no pregunta por lo que no sabe que existe. Así que va en el bloque que lee al
 * empezar cada conversación.
 *
 * Se calla en cuanto hay cifras guardadas en ese capítulo, que es la señal de
 * que alguien ya lo leyó y sacó los números. Y no dice de dónde vino el
 * análisis: puede haber llegado de la web o pegado desde RStudio, y en los dos
 * casos lo que falta es lo mismo.
 */
async function avisoDeAnalisis(proyecto, porCapitulo) {
  for (const capitulo of CAPITULOS_DE_RESULTADOS) {
    const cifras = porCapitulo.get(capitulo)?.datos?.resultados ?? [];
    if (cifras.length > 0) continue;

    let fecha = null;
    try {
      fecha = await almacen.fechaDeAnalisis(proyecto.id, capitulo);
    } catch {
      // Un aviso que no se puede comprobar no puede tumbar «mi_proyecto».
      continue;
    }
    if (!fecha) continue;

    return (
      'HAY UN ANÁLISIS SIN LEER: el tesista guardó su script de R y la salida de la consola ' +
      `(${fecha.toISOString().slice(0, 10)}), y todavía no se han sacado sus cifras. Léelo ` +
      'con "ver_analisis" ANTES de redactar los resultados, y guarda las cifras que vayan al ' +
      'texto con "guardar_analisis".'
    );
  }
  return null;
}

/**
 * Lo que el asistente lee sobre el proyecto, en texto plano.
 *
 * Va dentro de la respuesta de las herramientas en lugar de esperar a que el
 * asistente decida consultarlo. Delegar en que se acuerde de preguntar es
 * justo lo que no funciona: no se acuerda, y el tesista repite su tema por
 * cuarta vez.
 *
 * Devuelve null cuando no hay nada que contar, para no meter un bloque vacío en
 * cada respuesta.
 */
async function contexto(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;

  const porCapitulo = new Map(proyecto.stages.map((e) => [e.skillCode, e]));
  // El aviso cuenta como avance: quien solo ha mandado su análisis desde la web
  // tiene un proyecto sin tema ni capítulos, y sin esto el bloque saldría vacío
  // y el aviso con él.
  const aviso = await avisoDeAnalisis(proyecto, porCapitulo);
  // La ficha cuenta como avance: un informe con curso y entrega ya dichos no está vacío.
  // El país también: quien solo ha dicho que estudia en España tiene que recibir
  // ya su perfil, antes de fijar el tema.
  const hayAvance =
    proyecto.tema ||
    proyecto.fichaInforme ||
    paises.perfilPara(proyecto.pais) ||
    proyecto.stages.some((e) => e.estado !== 'PENDIENTE');
  if (!hayAvance && !aviso) return null;

  const cabecera = [];
  // Solo las tesis que se abrieron aparte llevan nombre: así quien tiene varias
  // ve con cuál está trabajando Claude, y al comprador no le sale nada nuevo.
  const esDocente = perfilDe(productCode).tipo === 'docente';
  if (proyecto.nombre) {
    cabecera.push(`${esDocente ? 'Curso activo' : 'Tesis activa'}: ${proyecto.nombre} (se cambia en el panel)`);
  }
  if (proyecto.tema) cabecera.push(`${esDocente ? 'Curso' : 'Tema'}: ${proyecto.tema}`);
  // La modalidad, para que Claude no le hable de hipótesis ni de muestra a
  // quien se titula por su experiencia en una empresa.
  if (perfilDe(productCode).modalidad === 'tsp') {
    cabecera.push('Modalidad: Trabajo de Suficiencia Profesional (sin hipótesis, sin instrumento ni muestra)');
  }
  // El libro no es una tesis: sin esto Claude le habla de asesor, jurado y
  // objetivos de investigación a quien escribe una guía.
  if (perfilDe(productCode).modalidad === 'libro') {
    cabecera.push(
      'Modalidad: Libro académico o guía (sin hipótesis, asesor ni jurado; cada capítulo del índice ' +
        'es un capítulo propio de "estructura_de_la_tesis")',
    );
  }
  if (esDocente) cabecera.push(MODALIDAD_DOCENTE);
  const donde = [proyecto.carrera, proyecto.universidad, paises.nombreDe(proyecto.pais)]
    .filter(Boolean)
    .join(' · ');
  if (donde) cabecera.push(donde);
  if (perfilDe(productCode).tipo === 'informe') {
    // El informe no tiene asesor: tiene curso, docente, integrantes y entrega.
    cabecera.push(...lineasDeFicha(proyecto.fichaInforme ?? {}, { conRubrica: true }));
  } else if (esDocente) {
    // El docente no tiene asesor ni norma de citas: sus referencias son las del sílabo.
    cabecera.push(lineaDeDocente(proyecto));
    cabecera.push(lineaDeMaterialDocente(await almacen.leerMaterial(proyecto.id).catch(() => null)));
  } else {
    cabecera.push(lineaDeAutor(proyecto, { pareja: await esTesisEnPareja(userId, productCode) }));
    // Un libro no tiene asesor: preguntárselo es tratarlo como tesista.
    const asesor = perfilDe(productCode).modalidad === 'libro' ? null : lineaDeAsesor(proyecto);
    if (asesor) cabecera.push(asesor);
  }
  if (!esDocente) {
    cabecera.push(
      lineaDeNorma(proyecto, {
        empresa: perfilDe(productCode).tipo === 'informe' && esDeEmpresa(proyecto.fichaInforme),
      }),
    );
  }

  // Se recorre el catálogo y no las etapas guardadas, para que los capítulos
  // que aún no ha tocado también salgan. Saber lo que falta es la mitad de
  // saber por dónde va.
  const catalogo = await skillService.listCatalog(productCode);
  const lineas = [];

  for (const skill of catalogo) {
    const etapa = porCapitulo.get(skill.code);
    const estado = etapa?.estado ?? 'PENDIENTE';
    lineas.push(`${MARCAS[estado]} ${skill.displayName}  (clave: ${skill.code})`);
    // Los campos van antes que el resumen: son lo exacto, y el resumen es el
    // matiz. Al revés, el asistente lee la prosa primero y ya no mira el dato.
    lineas.push(...etapas.comoTexto(skill.code, etapa?.datos));
    if (etapa?.resumen) lineas.push(`      quedó así: ${etapa.resumen}`);
  }

  // La estructura de su facultad va DETRÁS de las fases: las claves con las que
  // se guarda y se lee siguen siendo las del método, y leerlas antes que el
  // esquema es lo que evita que el asistente empiece a inventar claves nuevas.
  const estructura = esquemaDeCapitulos.comoTexto(proyecto.esquema, catalogo);
  // Lo que cambia del método en su país: estructura, fuentes, ley de datos.
  const perfilDePais = esTesisDelMetodo(productCode) ? paises.perfilPara(proyecto.pais) : null;

  return [
    'LO QUE ESTE SERVIDOR YA SABE DE SU PROYECTO',
    ...cabecera,
    '',
    ...lineas,
    '',
    ...(estructura ? [estructura, ''] : []),
    ...(perfilDePais ? [perfilDePais, ''] : []),
    ...(aviso ? [aviso, ''] : []),
    'Da esto por sabido: NO se lo vuelvas a preguntar. Si algo de aquí ya no es ' +
      'cierto porque lo han cambiado hablando, corrígelo con "guardar_avance".',
  ].join('\n');
}

/**
 * El autor de la tesis, en lo que lee el asistente.
 *
 * POR QUÉ SE DICE SIEMPRE, Y NO SOLO CUANDO FALTA
 * -----------------------------------------------
 * Sin dato, la portada sale con el nombre de la CUENTA, y eso es cierto casi
 * siempre —el tesista trabaja su propia tesis— pero no siempre: un asesor que
 * acompaña a varios, o una cuenta abierta con el nombre de otro, y la portada
 * sale con el nombre equivocado sin que nadie lo note hasta que se descarga el
 * Word. Se vio así, en uso real, el 17 de septiembre de 2026: la portada salió
 * a nombre del titular de la cuenta y no del tesista.
 *
 * El asistente no puede comprobarlo desde aquí —el nombre de la cuenta no entra
 * en este bloque, y consultarlo sería una consulta más en cada respuesta—, así
 * que se le pide que lo confirme UNA vez antes de la primera descarga.
 */
/** Quién es y qué hace un comprador de sesiones, para que Claude no le hable de tesis. */
const MODALIDAD_DOCENTE =
  'Modalidad: Sesiones de aprendizaje de educación superior. Es un DOCENTE que planifica su curso ' +
  'desde su sílabo: no investiga, no tiene asesor, ni fuentes, ni norma de citas.';

/** El docente que firma la portada, en lo que lee el asistente. */
function lineaDeDocente(proyecto) {
  if (proyecto.autor) return `Docente (portada): ${proyecto.autor}`;
  return (
    'Docente (portada): sin dato. La portada del Word saldrá con el nombre de la CUENTA. ' +
    'Confírmaselo UNA vez antes de que descargue —«¿las sesiones salen a tu nombre?»— y, si el ' +
    'nombre es otro, guárdalo con "guardar_avance" (autor). No vuelvas a preguntarlo después.'
  );
}

/** Lo que subió el docente: el sílabo, su formato de sesión, sus guías. */
function lineaDeMaterialDocente(lista) {
  if (!lista || lista.length === 0) {
    return (
      'Material del curso: nada subido. Para el sílabo, su formato de sesión o sus guías en Word, ' +
      'PDF, Excel o texto, dale el enlace con "material_del_curso"; si son fotos o un PDF escaneado, ' +
      'que los adjunte en el chat.'
    );
  }
  const nombres = lista.map((m, i) => `${i + 1}. ${m.nombre}`).join('; ');
  return `Material del curso, léelo con "material_del_curso" y su número: ${nombres}.`;
}

/** ¿La licencia vigente de este método es de tesis en pareja? (10-dic-2026) */
async function esTesisEnPareja(userId, productCode) {
  // Si no se puede saber, como siempre: un autor. No es razón para no contestar.
  try {
    return await projectRepository.esTesisEnPareja(userId, productCode);
  } catch {
    return false;
  }
}

function lineaDeAutor(proyecto, { pareja = false } = {}) {
  // Tesis en pareja (10-dic-2026): la portada lleva a los dos autores.
  if (pareja) {
    const dicho = proyecto.autor
      ? `Autores (portada): ${proyecto.autor}.`
      : 'Autores (portada): sin dato.';
    return (
      `${dicho} TESIS EN PAREJA: la hacen dos personas, cada una con su acceso, sobre esta misma ` +
      'tesis. La portada lleva a LOS DOS: si falta alguno, pide el nombre completo de ambos UNA vez ' +
      'y guárdalos juntos con "guardar_avance" (autor), separados por « y ». Puede escribirte ' +
      'cualquiera de los dos: no supongas cuál.'
    );
  }
  if (proyecto.autor) return `Autor (portada): ${proyecto.autor}`;
  return (
    'Autor (portada): sin dato. La portada del Word saldrá con el nombre de la CUENTA. ' +
    'Confírmaselo UNA vez antes de que descargue —«¿la tesis sale a tu nombre?»— y GUARDA LA ' +
    'RESPUESTA con "guardar_avance" (autor) aunque sea que sí: su nombre completo tal como sale en ' +
    'la portada, o el de quien firme si es otro. Mientras no se guarde, cada chat nuevo vuelve a ' +
    'preguntarlo (E2E del 9-nov-2026: cuatro veces en una misma tesis).'
  );
}

/**
 * El asesor, en lo que lee el asistente.
 *
 * Sin dato, se le pide que lo pregunte UNA vez: sale en la portada del Word y
 * es lo único de ella que el servidor no sabe. Vacío quiere decir «todavía no
 * tiene», y entonces se le dice que no insista: un asistente que pregunta lo
 * mismo en cada conversación cansa más de lo que ayuda.
 */
function lineaDeAsesor(proyecto) {
  if (proyecto.asesor) return `Asesor: ${proyecto.asesor}`;
  if (proyecto.asesor === '') return 'Asesor: todavía no tiene (ya se preguntó; no insistas).';
  if (proyecto.asesor === null) {
    return (
      'Asesor: sin dato. Sale en la portada del Word: pregúntaselo UNA vez cuando venga al ' +
      'caso y guárdalo con "guardar_avance" (asesor). Si aún no tiene, guarda asesor vacío y no ' +
      'vuelvas a preguntar.'
    );
  }
  return null;
}

/**
 * Los datos de cada etapa, con el tema del proyecto puesto donde corresponde.
 *
 * El tema vive en dos sitios y son el mismo dato: `Project.tema`, que es lo que
 * se enseña arriba de todo y en el panel, y el campo `tema` de la etapa de
 * delimitación. Sin unirlos aquí, un tesista que ya dijo su tema recibía
 * «falta fijar Tema delimitado», que es sencillamente falso y le haría
 * responder algo que ya había respondido.
 *
 * Se une al leer y no al escribir a propósito: dos copias del mismo dato acaban
 * discrepando, y entonces hay que decidir cuál manda.
 */
function datosPorEtapa(proyecto) {
  const porEtapa = new Map(proyecto.stages.map((e) => [e.skillCode, e.datos ?? {}]));

  if (proyecto.tema) {
    const delimitacion = porEtapa.get('tema-y-delimitacion') ?? {};
    porEtapa.set('tema-y-delimitacion', { tema: proyecto.tema, ...delimitacion });
  }

  return porEtapa;
}

/**
 * El panorama del proyecto: dónde está y qué le toca. Nada más.
 *
 * Es lo que lee el asistente al empezar una conversación, y por eso NO lleva
 * los acuerdos de los diez capítulos. Llevarlos costaba miles de tokens en cada
 * conversación nueva y se quedaban ocupando la ventana hasta el final, que es
 * justo lo que hace que una sesión larga se olvide de lo acordado a mitad.
 *
 * Lo acordado sigue estando: se pide capítulo a capítulo con
 * `detalleDeCapitulo`, y sigue viajando entero con el primer tramo de
 * `redactar`, que es el momento en que de verdad hace falta. `contexto` es esa
 * otra vista y no se toca.
 *
 * Devuelve null con el mismo criterio que `contexto`: existir no es tener algo
 * que contar.
 */
/**
 * Las secciones aparte del producto, en una línea del panorama, o null.
 *
 * Son las que se escriben al final y van delante en el Word —el resumen y la
 * introducción de un informe—. No están en el catálogo, así que sin esta línea
 * el asistente no sabría su clave. En tesis y artículo no hay, y no sale nada.
 */
function lineaDeSeccionesAparte(productCode, porCapitulo, ficha = null) {
  const apartes = seccionesAparteDe(productCode, ficha);
  if (apartes.length === 0) return null;

  const cada = apartes.map((s) => {
    const palabras = porCapitulo.get(s.clave)?.palabras ?? 0;
    const escrito = palabras > 0 ? ` · ${conMiles(palabras)} palabras` : ' · sin texto';
    return `${s.titulo} (${s.clave})${escrito}`;
  });
  return (
    `Secciones aparte, que el Word pone delante de todo: ${cada.join('; ')}. ` +
    'Se escriben al final y se guardan con "guardar_capitulo" y esa clave.'
  );
}

async function resumen(userId, productCode) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  if (!proyecto) return null;

  const porCapitulo = new Map(proyecto.stages.map((e) => [e.skillCode, e]));

  // El aviso cuenta como avance: quien solo ha mandado su análisis desde la web
  // tiene un proyecto sin tema ni capítulos, y sin esto el bloque saldría vacío
  // y el aviso con él.
  const aviso = await avisoDeAnalisis(proyecto, porCapitulo);
  // La ficha cuenta como avance: un informe con curso y entrega ya dichos no está vacío.
  // El país también: quien solo ha dicho que estudia en España tiene que recibir
  // ya su perfil, antes de fijar el tema.
  const hayAvance =
    proyecto.tema ||
    proyecto.fichaInforme ||
    paises.perfilPara(proyecto.pais) ||
    proyecto.stages.some((e) => e.estado !== 'PENDIENTE');
  if (!hayAvance && !aviso) return null;

  const cabecera = [];
  if (proyecto.tema) cabecera.push(proyecto.tema);
  const donde = [proyecto.carrera, proyecto.universidad, paises.nombreDe(proyecto.pais)]
    .filter(Boolean)
    .join(' · ');
  if (donde) cabecera.push(donde);
  const esDocente = perfilDe(productCode).tipo === 'docente';
  if (perfilDe(productCode).tipo === 'informe') {
    cabecera.push(...lineasDeFicha(proyecto.fichaInforme ?? {}));
  } else if (esDocente) {
    cabecera.push(MODALIDAD_DOCENTE, lineaDeDocente(proyecto));
  } else {
    cabecera.push(lineaDeAutor(proyecto, { pareja: await esTesisEnPareja(userId, productCode) }));
    // Un libro no tiene asesor: preguntárselo es tratarlo como tesista.
    const asesor = perfilDe(productCode).modalidad === 'libro' ? null : lineaDeAsesor(proyecto);
    if (asesor) cabecera.push(asesor);
  }

  // Se recorre el catálogo y no las etapas guardadas, para que los capítulos
  // que aún no ha tocado también salgan. Saber lo que falta es la mitad de
  // saber por dónde va.
  const ancho = Math.max(0, ...catalogo.map((s) => s.displayName.length));
  const cuenta = { LISTO: 0, EN_CURSO: 0, PENDIENTE: 0 };
  let palabrasTotales = 0;

  const lineas = catalogo.map((skill) => {
    const etapa = porCapitulo.get(skill.code);
    // Un estado que no esté en MARCAS se cuenta como pendiente en vez de
    // tumbar la herramienta. Hoy no puede pasar —el enum de Prisma tiene esos
    // tres—, pero esto lo lee el asistente al empezar cada conversación y un
    // estado nuevo en la base no puede dejar a nadie sin panorama.
    const estado = MARCAS[etapa?.estado] ? etapa.estado : 'PENDIENTE';
    // El avance es de las fases: las herramientas de apoyo se listan, pero no
    // cuentan. Es la misma regla que ya aplica el panel, y por el mismo motivo
    // que explica `esApoyo`: contarlas dejaba en «9 de 11» a quien había
    // terminado los nueve capítulos.
    if (!esApoyo(skill.displayName)) cuenta[estado] += 1;

    const palabras = etapa?.palabras ?? 0;
    palabrasTotales += palabras;

    // La clave va en cada línea: es lo que hay que pasarle a las demás
    // herramientas, y sin ella el asistente tiene que ir a buscarla a otra.
    return (
      `${MARCAS[estado].padEnd(ANCHO_MARCA)} ${skill.displayName.padEnd(ancho)}  ` +
      `(${skill.code})` +
      (palabras > 0 ? `  · ${conMiles(palabras)} palabras` : '')
    );
  });

  const recuento =
    `${cuenta.LISTO} ${cuenta.LISTO === 1 ? 'cerrado' : 'cerrados'} · ` +
    `${cuenta.EN_CURSO} en curso · ${cuenta.PENDIENTE} sin empezar` +
    (palabrasTotales > 0 ? ` · ${conMiles(palabrasTotales)} palabras guardadas` : '') +
    '.';

  const siguiente = await siguientePaso(userId, productCode);
  const loSuyo = [];

  if (siguiente) {
    loSuyo.push(`Le toca: ${siguiente.displayName} (clave: ${siguiente.code}).`);
    // Aquí se dice en una línea; la explicación entera la da `ver_capitulo`.
    // En el panorama, cuatro frases sobre un capítulo que aún no ha abierto
    // son cuatro frases que se saltan.
    const faltan = etapas.queFalta(siguiente.code, datosPorEtapa(proyecto));
    if (faltan.length > 0) loSuyo.push(`Antes de empezarlo falta fijar: ${faltan.join(', ')}.`);
  } else {
    loSuyo.push('Tiene todos los capítulos dados por buenos.');
  }
  // Junto a lo que le toca y no en la cabecera: la cabecera es lo que se sabe
  // de la tesis, y sin tema ni carrera tiene que quedar vacía para que el
  // panorama empiece por los capítulos.
  const deEmpresa = perfilDe(productCode).tipo === 'informe' && esDeEmpresa(proyecto.fichaInforme);
  if (!esDocente) loSuyo.push(lineaDeNorma(proyecto, { empresa: deEmpresa }));
  // La biblioteca es de formatos de universidades: un libro no tiene facultad.
  const conBiblioteca = perfilDe(productCode).tipo === 'tesis' && perfilDe(productCode).modalidad !== 'libro';
  loSuyo.push(lineaDeFormato(proyecto, { empresa: deEmpresa, conBiblioteca }));
  // En el informe, lo que subió del docente: sin esta línea Claude no sabe que existe.
  if (perfilDe(productCode).tipo === 'informe') {
    loSuyo.push(
      lineaDeMaterial(await almacen.leerMaterial(proyecto.id).catch(() => null), { empresa: deEmpresa }),
    );
  }
  // Y en las sesiones, su sílabo y su formato.
  if (esDocente) {
    loSuyo.push(lineaDeMaterialDocente(await almacen.leerMaterial(proyecto.id).catch(() => null)));
  }

  // Por bloques y filtrando los vacíos: un proyecto sin tema todavía, o un
  // catálogo que aún no se ha publicado, dejaban una sección en blanco y la
  // respuesta empezaba por una línea vacía.
  return [
    cabecera.join('\n'),
    lineas.join('\n'),
    lineaDeSeccionesAparte(productCode, porCapitulo, proyecto.fichaInforme),
    recuento,
    aviso,
    loSuyo.join('\n'),
    // Solo en la tesis: es la que cambia de estructura, fuentes y ley según el
    // país. El artículo lo manda la revista y el informe, el docente.
    esTesisDelMetodo(productCode) ? paises.perfilPara(proyecto.pais) : null,
    // Sin esta línea, el asistente da por hecho que lo que no está aquí no
    // existe y se pone a preguntarle al tesista lo que ya decidió, que es
    // exactamente lo que este módulo entero existe para evitar.
    'LO ACORDADO EN CADA CAPÍTULO ESTÁ GUARDADO, pero no cabe aquí: esto es el panorama. ' +
      'Míralo con "ver_capitulo" y la clave ANTES de preguntarle nada de ese capítulo. ' +
      'NO le hagas repetir lo que ya está decidido.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Lo acordado en UN capítulo, con sus campos y lo que le falta.
 *
 * La otra mitad de `resumen`: el panorama dice dónde está y esto dice qué se
 * decidió. Devuelve el ACUERDO, nunca el texto redactado — de ese solo sale
 * cuánto ocupa y de cuándo es, que es lo que hay que saber para no
 * sobrescribirlo sin querer.
 *
 * Comprueba el grupo aunque quien llame ya lo haya comprobado: que un capítulo
 * no salga en el catálogo de una licencia no impide pedirlo por su clave, y
 * esta función es una lectura del proyecto de alguien.
 */
async function detalleDeCapitulo(userId, productCode, skillCode) {
  const [proyecto, skill] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.findByCode(skillCode),
  ]);

  if (!skill || !skillService.perteneceAlGrupo(skill, productCode)) return null;

  const etapa = (proyecto?.stages ?? []).find((e) => e.skillCode === skillCode) ?? null;
  const estado = etapa?.estado ?? 'PENDIENTE';
  const datos = proyecto ? (datosPorEtapa(proyecto).get(skillCode) ?? null) : null;

  const palabras = etapa?.palabras ?? 0;
  const escrito =
    palabras > 0
      ? `${conMiles(palabras)} palabras` +
        (etapa?.textoAt ? `, guardadas el ${etapa.textoAt.toISOString().slice(0, 10)}` : '')
      : 'sin texto guardado';

  const partes = [`${skill.displayName} (${skillCode}) · ${MARCAS[estado]} · ${escrito}`];

  const acordado = etapas.comoTexto(skillCode, datos);
  if (acordado.length > 0 || etapa?.resumen) {
    partes.push('', 'LO ACORDADO');
    partes.push(...acordado);
    if (etapa?.resumen) partes.push(`      quedó así: ${etapa.resumen}`);
  }

  const campos = etapas.camposDe(skillCode);
  if (campos.length > 0) {
    const puesto = (campo) => {
      const valor = datos?.[campo.clave];
      return Array.isArray(valor) ? valor.length > 0 : Boolean(valor);
    };

    partes.push('', 'CAMPOS DE ESTE CAPÍTULO — van dentro de "datos", en guardar_avance');
    for (const campo of campos) {
      partes.push(`      ${campo.clave}${campo.lista ? ' (lista)' : ''} — ${campo.pista}`);
    }

    // Se dicen CUÁLES faltan, no cuántos: es lo que hay que preguntarle al
    // tesista, y una cuenta no se puede preguntar.
    const sinFijar = campos.filter((campo) => !puesto(campo));
    partes.push(
      sinFijar.length > 0
        ? `      SIN FIJAR: ${sinFijar.map((c) => c.clave).join(', ')}`
        : '      Están todos fijados.',
    );
  }

  const aviso = proyecto
    ? avisoDeRequisitos(etapas.queFalta(skillCode, datosPorEtapa(proyecto)))
    : null;
  if (aviso) partes.push('', aviso);

  return partes.join('\n');
}

/**
 * El aviso de que a un capítulo le faltan cosas de los anteriores.
 *
 * Se comprueba al empezar el capítulo, que es el único momento en que sirve de
 * algo: después, el tesista ya ha escrito. Devuelve null cuando no falta nada, y
 * también cuando esa etapa no declara requisitos — no se inventan.
 */
async function loQueFalta(userId, productCode, skillCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;

  return avisoDeRequisitos(etapas.queFalta(skillCode, datosPorEtapa(proyecto)));
}

/**
 * El aviso de requisitos, ya redactado. Null cuando no falta nada.
 *
 * Sale de `loQueFalta` para que `detalleDeCapitulo` lo diga con las mismas
 * palabras sin volver a leer el proyecto de la base: cuando ya se tiene
 * delante, pedirlo otra vez es una consulta de más en la ruta más caliente.
 */
function avisoDeRequisitos(faltan) {
  if (faltan.length === 0) return null;

  return (
    `ANTES DE REDACTAR: falta fijar ${faltan.join(', ')}.\n` +
    'Eso viene de un capítulo anterior y este se apoya en ello. Pregúntaselo al tesista y ' +
    'guárdalo con "guardar_avance" antes de seguir. Si redactáis sin eso, el capítulo no ' +
    'va a cuadrar con los de antes y habrá que rehacerlo.'
  );
}

/**
 * Guarda lo que quedó decidido.
 *
 * Crea el proyecto si hacía falta: se crea cuando hay algo que recordar, no al
 * comprar. Una fila vacía por comprador solo serviría para no poder distinguir
 * «no ha empezado» de «no ha comprado».
 */
function guardarAvance(argumentos) {
  return enSerie(claveDeProyecto(argumentos), () => guardarAvanceEnSuTurno(argumentos));
}

async function guardarAvanceEnSuTurno({ userId, productCode, ...entrada }) {
  const datos = guardarAvanceSchema.parse(entrada);

  // La ficha solo la tiene el informe estudiantil, y llega por partes: se funde
  // con la que había para que decir el docente no borre el curso.
  const cambios = { ...datos };
  if (datos.informe && perfilDe(productCode).tipo === 'informe') {
    const actual = await projectRepository.buscar(userId, productCode);
    cambios.fichaInforme = fusionarFicha(actual?.fichaInforme, datos.informe);
  }

  const proyecto = await projectRepository.asegurar(userId, productCode, cambios);

  let etapa = null;
  let camposGuardados = [];

  if (datos.capitulo) {
    /**
     * Los datos sueltos se fusionan con los que ya había.
     *
     * Un asistente que corrige los objetivos específicos no puede borrar de
     * paso el problema general solo porque esa llamada no lo mencionaba. Es la
     * misma regla que gobierna el resto de la memoria.
     */
    const actual = await projectRepository.buscar(userId, productCode);
    const previa = (actual?.stages ?? []).find((e) => e.skillCode === datos.capitulo);

    let paraGuardar;
    const limpio = etapas.limpiar(datos.capitulo, datos.datos);

    if (limpio) {
      paraGuardar = etapas.fusionar(previa?.datos, limpio);
      camposGuardados = Object.keys(limpio);
    }

    /**
     * Anotar algo de un capítulo lo pone en curso.
     *
     * Un capítulo con el tema, la población y el periodo ya fijados no está
     * «sin empezar», y el panel diciendo que sí es sencillamente falso. Sube
     * solo desde PENDIENTE: no rebaja un capítulo cerrado, y no pisa el estado
     * que venga dicho a propósito en esta misma llamada.
     */
    const anota = Boolean(limpio || datos.resumen);
    const arranca = anota && !datos.estado && (previa?.estado ?? 'PENDIENTE') === 'PENDIENTE';

    etapa = await projectRepository.guardarEtapa(proyecto.id, datos.capitulo, {
      estado: datos.estado ?? (arranca ? 'EN_CURSO' : undefined),
      resumen: datos.resumen,
      datos: paraGuardar,
    });
  }

  return { proyecto, etapa, camposGuardados };
}

/**
 * Qué toca ahora, si se puede saber.
 *
 * La primera FASE del catálogo que no esté LISTA. No adivina más allá de eso:
 * el orden del método es una recomendación, y un tesista que salte al capítulo
 * III porque su asesor se lo pidió no está haciéndolo mal.
 *
 * Las herramientas de apoyo quedan fuera. Se usan cuando hacen falta, no en
 * orden, y ponerlas en la fila tenía dos efectos malos: al que cerraba sus
 * nueve capítulos se le ofrecía «Bajar similitud» como si fuera el décimo, y
 * nunca llegaba a oír que había terminado. Es la misma regla que ya aplica el
 * panel en `deUsuario`, y el porqué está en `esApoyo`.
 */
async function siguientePaso(userId, productCode) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  if (catalogo.length === 0) return null;

  const etapas = proyecto?.stages ?? [];
  const listos = new Set(etapas.filter((e) => e.estado === 'LISTO').map((e) => e.skillCode));
  const enCurso = new Set(etapas.filter((e) => e.estado === 'EN_CURSO').map((e) => e.skillCode));
  const fases = catalogo.filter((s) => !esApoyo(s.displayName));

  return faseParaRetomar(fases, proyecto?.retomarEn, (s) =>
    listos.has(s.code) ? 'LISTO' : enCurso.has(s.code) ? 'EN_CURSO' : 'PENDIENTE',
  );
}

/**
 * La fase por la que se retoma, entre las del método en su orden.
 *
 * Primero la que eligió el tesista en el panel, mientras no esté cerrada: con
 * varias a medias, solo él sabe cuál quiere seguir hoy. Si no eligió —o la que
 * eligió ya está LISTA, o salió del catálogo—, la primera en curso: antes se
 * ofrecía la primera sin cerrar, y a quien tenía el Capítulo I a medias y el tema
 * ya fijado se le decía «Le toca: 1 · Tema y delimitación». Si no hay ninguna en
 * curso, la primera sin cerrar. Nula cuando están todas LISTAS.
 *
 * La usan el panel y el conector, para que la web y Claude digan lo mismo.
 */
function faseParaRetomar(fases, retomarEn, estadoDe) {
  const elegida = retomarEn ? fases.find((f) => f.code === retomarEn) : null;
  if (elegida && estadoDe(elegida) !== 'LISTO') return elegida;
  return (
    fases.find((f) => estadoDe(f) === 'EN_CURSO') ??
    fases.find((f) => estadoDe(f) !== 'LISTO') ??
    null
  );
}

/**
 * Guarda el texto de un capítulo.
 *
 * El texto va a disco y en la base solo queda cuánto ocupa y de cuándo es. Ver
 * `project.storage` para el porqué.
 */
function guardarCapitulo(argumentos) {
  return enSerie(claveDeProyecto(argumentos), () => guardarCapituloEnSuTurno(argumentos));
}

async function guardarCapituloEnSuTurno({ userId, productCode, ...entrada }) {
  const datos = guardarCapituloSchema.parse(entrada);

  const proyecto = await projectRepository.asegurar(userId, productCode);

  // Una sola sección: se lee el capítulo, se cambia esa y se guarda entero. Va
  // dentro del turno del proyecto (`enSerie`), así que dos cambios a la vez no
  // se pisan.
  let texto = datos.texto;
  if (datos.seccion || datos.despuesDe) {
    const anterior = (await almacen.leer(proyecto.id, datos.capitulo)) ?? '';
    texto = secciones.cambiar(anterior, datos.texto, { seccion: datos.seccion, despuesDe: datos.despuesDe });
  }

  const { palabras } = await almacen.guardar(proyecto.id, datos.capitulo, texto, {
    anadir: datos.anadir === true && !datos.seccion && !datos.despuesDe,
  });

  // El capítulo pasa a EN_CURSO por escribir en él, pero nunca a LISTO: darlo
  // por bueno es del tesista. Y si ya estaba LISTO no se rebaja, porque volver
  // a tocar un capítulo cerrado para corregir una coma no lo reabre.
  const etapaActual = await projectRepository.buscar(userId, productCode);
  const previa = (etapaActual?.stages ?? []).find((e) => e.skillCode === datos.capitulo);

  const etapa = await projectRepository.guardarEtapa(proyecto.id, datos.capitulo, {
    estado: previa?.estado === 'LISTO' ? undefined : 'EN_CURSO',
    palabras,
    textoAt: new Date(),
  });

  return { palabras: etapa.palabras ?? palabras };
}

/**
 * El Word con todo lo escrito hasta ahora.
 *
 * Solo entran los capítulos que tienen texto, en el orden del método. Devuelve
 * null si no hay ni uno: un documento con la portada y nada más parece un fallo
 * del servidor y no lo es.
 */
/** Lo que va en la portada de un informe, sacado del proyecto y de su ficha. */
/**
 * El año del periodo del curso, para la portada de las sesiones.
 *
 * Salía el de hoy: un ciclo 2027-0 planificado en diciembre llevaba «2026» en la
 * portada (prueba de Sesiones del 7-dic-2026). Se toma de la ficha de la Fase 0:
 * el periodo («ciclo de verano 2027-0») y, si no está, el ciclo («2026-I»).
 * Sin un año escrito ahí, nulo, y la portada pone el de hoy, como antes.
 */
function anioDelPeriodo(etapas = []) {
  const ficha = etapas.find((e) => e.skillCode === 'sesiones-fase0-silabo')?.datos ?? {};
  for (const valor of [ficha.periodo, ficha.ciclo]) {
    const anio = String(valor ?? '').match(/\b(?:19|20)\d{2}\b/);
    if (anio) return Number(anio[0]);
  }
  return null;
}

function datosDePortadaInforme(proyecto, nombre) {
  const ficha = proyecto.fichaInforme ?? {};
  const tipo = NOMBRE_DE_TIPO[ficha.tipo];
  if (esDeEmpresa(ficha)) {
    // Sin curso ni docente, y sin la institución: la de un informe de empresa es
    // la empresa. `ambito` le dice a `armar` qué portada poner.
    return {
      ambito: 'empresa',
      empresa: ficha.empresa,
      tema: proyecto.tema,
      tipo: tipo ? tipo.charAt(0).toUpperCase() + tipo.slice(1) : null,
      destinatario: ficha.destinatario,
      preparadoPor: ficha.preparadoPor,
      cargo: ficha.cargo,
      nombre,
      periodo: ficha.periodo,
      ciudad: ficha.ciudad,
      fechaEntrega: ficha.fechaEntrega,
      confidencial: ficha.confidencial === true,
    };
  }
  return {
    institucion: proyecto.universidad,
    programa: proyecto.carrera,
    tema: proyecto.tema,
    curso: ficha.curso,
    tipo: tipo ? tipo.charAt(0).toUpperCase() + tipo.slice(1) : null,
    docente: ficha.docente,
    integrantes: ficha.integrantes ?? [],
    nombre,
    cicloSeccion: ficha.cicloSeccion,
    ciudad: ficha.ciudad,
    fechaEntrega: ficha.fechaEntrega,
  };
}

async function armarWord(userId, productCode) {
  const [proyecto, catalogo, nombre] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
    projectRepository.nombreDe(userId),
  ]);

  if (!proyecto) return null;

  const conTexto = new Set(
    proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );

  // Delante, las secciones aparte del producto: el resumen y la introducción de un
  // informe se escriben al final pero van primero. En tesis y artículo no hay.
  const perfil = perfilDe(productCode);
  const enOrden = [
    ...seccionesAparteDe(productCode, proyecto.fichaInforme).map((s) => ({ titulo: s.titulo, partes: [s.clave] })),
    /**
     * Y detrás, los capítulos del documento.
     *
     * Con el esquema de su facultad, los suyos: renumerados, renombrados y con
     * varias fases fundidas en uno si su reglamento lo pide. Sin esquema, el
     * catálogo tal cual, que es como salía el Word hasta ahora. Ver
     * `project.esquema`.
     */
    ...esquemaDeCapitulos.capitulosDelDocumento({ esquema: proyecto.esquema, catalogo, conTexto }).capitulos,
  ];

  /** Lee el texto de cada capítulo y descarta los que no tienen ninguno. */
  const conSuTexto = async (lista) => {
    const escritos = [];
    for (const capitulo of lista) {
      // Un capítulo puede salir de varias fases —«Resultados y discusión»—, y se
      // pegan en su orden, separadas como dos bloques de texto.
      const partes = [];
      for (const clave of capitulo.partes) {
        if (!conTexto.has(clave)) continue;
        const texto = await almacen.leer(proyecto.id, clave);
        if (texto && texto.trim() !== '') partes.push(texto.trim());
      }
      // `anexo` viaja hasta el Word: los anexos se imprimen DETRÁS de la lista
      // de referencias, no en su sitio del esquema (ver `project.esquema`).
      if (partes.length > 0) {
        escritos.push({
          titulo: capitulo.titulo,
          anexo: Boolean(capitulo.anexo),
          ...(capitulo.porDefecto ? { porDefecto: true } : {}),
          texto: partes.join('\n\n'),
        });
      }
    }
    return escritos;
  };

  const capitulos = await conSuTexto(enOrden);

  /**
   * Sin capítulos no hay documento, aunque haya cosas trabajadas.
   *
   * Se probó lo contrario —mientras no existiera el Capítulo I, armar el Word
   * con lo que hubiera— y salía una tesis cuyo primer título era «Tema y
   * delimitación»: el nombre de una fase del método encabezando un documento
   * académico, y en el índice. Los nombres de las fases sirven para hablar con
   * el tesista, no para titular su tesis.
   *
   * Lo que produce la Fase 1 se le enseña en el chat y queda guardado en su
   * proyecto; el Word empieza cuando empieza la tesis.
   */
  if (capitulos.length === 0) return null;

  const figuras = await figurasDeLaSesion(proyecto.id, capitulos);

  /**
   * Las citas se resuelven ahora, no al escribir el capítulo.
   *
   * Así, si una ficha se corrige en Zotero —el año que estaba mal, el DOI que
   * faltaba—, la siguiente descarga sale corregida en el texto Y en la lista de
   * referencias a la vez. Guardar la cita ya montada dentro del capítulo
   * congelaría el error para siempre.
   */
  const claves = [...new Set(capitulos.flatMap((c) => citas.clavesDe(c.texto)))];
  const fuentes = await referenceService.porClaves(claves, userId);
  // Los estilos de su facultad, si los subió. Sin ellos sale el formato de
  // tesis por defecto, que es lo que había hasta ahora.
  const estilos = await almacen.leerPlantilla(proyecto.id).catch(() => null);
  // Sus márgenes y tamaño de página, si la plantilla los traía. Solo con
  // estilos: una página sin su plantilla sería de una plantilla ya quitada.
  const pagina = estilos ? await almacen.leerPagina(proyecto.id).catch(() => null) : null;
  // Numeración, encabezado, pie y portada, si la plantilla los traía.
  const partes = estilos ? await almacen.leerPartes(proyecto.id).catch(() => null) : null;

  // Toda consulta y lectura termina aquí. Al pool sólo cruzan datos clonables.
  const cuenta = await zoteroRepository.deUsuario(userId).catch(() => null);
  const mendeley = cuenta ? null : await mendeleyRepository.deUsuario(userId).catch(() => null);
  let recursos;
  try {
    recursos = normas.recursosDe(proyecto.estiloCitas);
  } catch (error) {
    // La ausencia del estilo conserva el mismo APA de respaldo que citeproc.
    recursos = { error: error.message };
  }
  const uris = fuentes.map((fuente) => [fuente.ref,
    zoteroCampos.urisDeZotero(fuente, { cuenta, bibliotecaDeLaCasa: env.zoteroLibrary })]);
  const preferenciasZotero = cuenta ? zoteroCampos.preferencias({
    norma: proyecto.estiloCitas, idioma: proyecto.idiomaCitas,
  }) : null;

  /**
   * Quién firma la portada: el autor del proyecto y, si no se ha dicho, el
   * nombre de la cuenta, que es lo que se hacía antes de que existiera el campo.
   */
  const autor = proyecto.autor?.trim() || nombre;

  const opciones = {
    tema: proyecto.tema,
    carrera: proyecto.carrera,
    universidad: proyecto.universidad,
    asesor: proyecto.asesor,
    nombre: autor,
    estilos,
    pagina,
    partes,
    figuras,
    ...(perfil.tipo === 'informe' ? { portadaInforme: datosDePortadaInforme(proyecto, autor) } : {}),
    // El logo y las hojas de jurado, dedicatoria y agradecimientos son de tesis.
    // El libro no: no tiene jurado ni el recuadro del logo de una universidad.
    ...(perfil.tipo === 'tesis' && perfil.modalidad !== 'libro' ? { paginasDeTesis: true } : {}),
    ...(perfil.modalidad === 'libro' ? { asesor: null } : {}),
    ...(perfil.modalidad === 'tsp' ? { modalidad: 'Trabajo de Suficiencia Profesional' } : {}),
    // Las sesiones: «Docente:» en la portada, sin asesor, y una sesión por página.
    ...(perfil.tipo === 'docente' ? { rotuloAutor: 'Docente: ', asesor: null, seccionPorPagina: true,
      anioPortada: anioDelPeriodo(proyecto.stages) } : {}),
    // Un artículo (empírico o revisión) sale como manuscrito de revista: título,
    // sin portada de tesis ni índice. El empírico salía con «Tesis» y «Autor:»
    // (E2E del 7-nov-2026).
    ...(perfil.tipo === 'articulo' ? { manuscrito: true } : {}),
  };
  const { buffer, usadas, perdidas, norma, normaError } = await wordPool.ejecutar('proyecto', {
    capitulos, fuentes, estiloCitas: proyecto.estiloCitas, idiomaCitas: proyecto.idiomaCitas,
    recursos, uris, preferenciasZotero, mendeley: mendeley ? { profileId: mendeley.profileId } : null,
    opciones,
  });
  if (normaError) {
    logger.error(
      { err: Object.assign(new Error(normaError.message), normaError), userId, productCode, norma: proyecto.estiloCitas },
      'No se pudo aplicar la norma de citas; el Word sale en APA de respaldo',
    );
  }
  if (perdidas.length > 0) {
    logger.warn({ userId, productCode, perdidas }, 'Citas del Word que no corresponden a ninguna fuente');
  }

  return {
    buffer,
    nombreArchivo: documento.nombreDeArchivo(proyecto.tema, perfil.archivo ?? (perfil.tipo === 'informe' ? 'informe' : 'tesis')),
    capitulos: capitulos.length,
    referencias: usadas,
    citasPerdidas: perdidas,
    norma,
  };
}

/**
 * La bibliografía en BibTeX, para quien escribe en LaTeX.
 *
 * SALE DE LAS MISMAS CITAS QUE EL WORD, y eso es lo que garantiza que las dos
 * salidas no puedan discrepar: se leen las claves de los capítulos, se resuelven
 * contra las fuentes y se escribe lo que se usó. Ni una fuente de más —una
 * bibliografía con lo que no se citó es un error de bulto— ni una de menos.
 *
 * Devuelve null cuando no hay ni una cita resuelta. Un `.bib` vacío compila y no
 * imprime nada, así que el tesista descubriría el problema al final, mirando una
 * bibliografía en blanco sin saber por qué.
 */
/**
 * Las secciones aparte con el título que les toca a este proyecto.
 *
 * El resumen de un informe de empresa es un resumen ejecutivo, y así se titula en
 * el Word y en el panorama. La clave no cambia: es la misma sección.
 */
function seccionesAparteDe(productCode, ficha) {
  const apartes = perfilDe(productCode).seccionesAparte;
  if (!esDeEmpresa(ficha)) return apartes;
  return apartes.map((s) => (s.clave === 'informe-resumen' ? { ...s, titulo: 'Resumen ejecutivo' } : s));
}

/**
 * El catálogo con las secciones aparte del producto delante.
 *
 * Lo que recorre lo escrito —el .bib, la evidencia, el repaso— tiene que ver
 * también el resumen y la introducción de un informe: ahí también hay citas.
 * En tesis y artículo devuelve el catálogo tal cual.
 */
function conSeccionesAparte(productCode, catalogo, { esquema = null, conTexto = new Set() } = {}) {
  const apartes = perfilDe(productCode).seccionesAparte.map((s) => ({
    code: s.clave,
    displayName: s.titulo,
  }));

  /**
   * Y los capítulos del documento, en el orden en que salen en el Word.
   *
   * Con el esquema de su facultad hay que pasar por aquí o se pierden dos
   * cosas: las citas de un capítulo propio —que no está en el catálogo— no
   * llegarían al .bib ni al repaso de evidencia, y el tesista tendría una
   * bibliografía a la que le faltan fuentes sin saber por qué. Sin esquema
   * devuelve el catálogo tal cual, que es lo que había.
   */
  const nombreDeFase = new Map(catalogo.map((s) => [s.code, s.displayName]));
  /**
   * Con las fases de trabajo dentro, aunque no se impriman.
   *
   * El cuestionario y la propuesta de tema no salen en el Word, pero sí llevan
   * citas. Dejarlas fuera de aquí le quitaría al .bib las fuentes de la escala
   * que adaptó, y el repaso de evidencia de su cuestionario devolvería «no hay
   * nada escrito» sobre un texto que sí existe.
   */
  const { capitulos } = esquemaDeCapitulos.capitulosDelDocumento({
    esquema,
    catalogo,
    conTexto,
    incluirFasesDeTrabajo: true,
  });
  const delDocumento = capitulos.flatMap((capitulo) =>
    capitulo.partes.map((code) => ({
      code,
      // Un capítulo que junta varias fases se dice con las dos: quien lee el
      // repaso necesita saber de qué parte del texto le están hablando.
      displayName:
        capitulo.partes.length > 1
          ? `${capitulo.titulo} · ${nombreDeFase.get(code) ?? code}`
          : capitulo.titulo,
    })),
  );

  return [...apartes, ...delDocumento];
}

async function armarBibtex(userId, productCode) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  if (!proyecto) return null;

  const conTexto = new Set(
    proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );

  const textos = [];
  for (const skill of conSeccionesAparte(productCode, catalogo, { esquema: proyecto.esquema, conTexto })) {
    if (!conTexto.has(skill.code)) continue;
    const texto = await almacen.leer(proyecto.id, skill.code);
    if (texto && texto.trim() !== '') textos.push(texto);
  }

  const claves = [...new Set(textos.flatMap((texto) => citas.clavesDe(texto)))];
  if (claves.length === 0) return null;

  const fuentes = await referenceService.porClaves(claves, userId, { conResumen: true });
  if (fuentes.length === 0) return null;

  // Las claves que no resuelven se anotan pero no cortan la descarga: es el
  // mismo criterio que el Word, donde salen como «CITA SIN LOCALIZAR». Aquí no
  // se pueden marcar dentro del archivo —un `.bib` no tiene dónde— así que se
  // devuelven aparte para que quien llame decida cómo decirlo.
  const encontradas = new Set(fuentes.map((f) => f.ref));
  const perdidas = claves.filter((clave) => !encontradas.has(clave));

  if (perdidas.length > 0) {
    logger.warn({ userId, productCode, perdidas }, 'Citas sin fuente al armar el BibTeX');
  }

  return {
    contenido: bibtex.armar(fuentes),
    nombreArchivo: documento.nombreDeArchivo(proyecto.tema).replace(/\.docx$/i, '.bib'),
    referencias: fuentes.length,
    citasPerdidas: perdidas,
  };
}

/**
 * Qué sostiene cada afirmación de la tesis.
 *
 * Lee los capítulos escritos y devuelve, por cada uno, qué se afirma con fuente
 * y qué se afirma sin ella. `capitulo` acota a uno solo; sin él se revisa todo
 * lo escrito.
 */
async function revisarEvidencia(userId, productCode, { capitulo = null } = {}) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  if (!proyecto) return null;

  const conTexto = new Set(
    proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );

  const capitulos = [];
  for (const skill of conSeccionesAparte(productCode, catalogo, { esquema: proyecto.esquema, conTexto })) {
    if (!conTexto.has(skill.code)) continue;
    if (capitulo && skill.code !== capitulo) continue;

    const texto = await almacen.leer(proyecto.id, skill.code);
    if (texto && texto.trim() !== '') {
      // En Resultados las cifras salen de sus datos, no de una fuente.
      capitulos.push({ titulo: skill.displayName, texto, datosPropios: CAPITULOS_DE_RESULTADOS.includes(skill.code) });
    }
  }

  if (capitulos.length === 0) return null;

  // Se buscan las fuentes para poder decir CUÁL respalda cada afirmación, no
  // solo que hay una. «Respaldado por la clave AR97D22F86» no le dice nada a
  // nadie; «respaldado por Tinto (1975)» sí.
  const claves = [...new Set(capitulos.flatMap((c) => citas.clavesDe(c.texto)))];
  const fuentes = await referenceService.porClaves(claves, userId);
  const porClave = new Map(fuentes.map((f) => [f.ref, f]));

  return evidencia.revisar(capitulos, porClave);
}

/**
 * Los capítulos escritos del proyecto, con su texto: `[{ code, titulo, texto }]`.
 * `capitulo` acota a uno.
 */
async function capitulosConTexto(proyecto, productCode, catalogo, capitulo = null) {
  const conTexto = new Set(
    proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );
  const capitulos = [];
  for (const skill of conSeccionesAparte(productCode, catalogo, { esquema: proyecto.esquema, conTexto })) {
    if (!conTexto.has(skill.code)) continue;
    if (capitulo && skill.code !== capitulo) continue;
    const texto = await almacen.leer(proyecto.id, skill.code);
    if (texto && texto.trim() !== '') capitulos.push({ code: skill.code, titulo: skill.displayName, texto });
  }
  return capitulos;
}

/**
 * El autor lee lo que cita. Ver `project.verificacion`.
 *
 * Sin `confirmar`, devuelve cada fuente citada con su estado. Con `confirmar`
 * —lo que el autor respondió tras leerlas— lo guarda primero. Null si no hay
 * proyecto o no hay nada escrito.
 */
async function verificarCitas(userId, productCode, { capitulo = null, confirmar = [] } = {}) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);
  if (!proyecto) return null;

  // Sin las fichas de trabajo (la Ficha, la Matriz): no van al artículo, y sus
  // citas se verifican cuando se escriben en las secciones. Contadas, la
  // trazabilidad daba doce «sin verificar» con la Introducción al día
  // (E2E del 7-nov-2026). Si se pide una por su clave, sí se verifica.
  const capitulos = (await capitulosConTexto(proyecto, productCode, catalogo, capitulo)).filter(
    (c) => capitulo || !esquemaDeCapitulos.NUNCA_EN_EL_DOCUMENTO.has(c.code),
  );
  if (capitulos.length === 0) return null;

  const claves = [...new Set(capitulos.flatMap((c) => citas.clavesDe(c.texto)))];
  // Con el resumen: la ficha que lee el autor lo enseña (`verificacion.ficha`).
  const fuentes =
    claves.length > 0 ? await referenceService.porClaves(claves, userId, { conResumen: true }) : [];
  const porClave = new Map(fuentes.map((f) => [f.ref, f]));

  // Leer, aplicar y escribir en serie: dos confirmaciones seguidas no se pisan.
  return enSerie(`verificacion:${proyecto.id}`, async () => {
    let registro = await almacen.leerVerificacion(proyecto.id);
    let aplicadas = [];
    let rechazadas = [];

    if (confirmar.length > 0) {
      const antes = verificacion.inventario(capitulos, porClave, registro);
      ({ registro, aplicadas, rechazadas } = verificacion.aplicar(registro, confirmar, antes));
      if (aplicadas.length > 0) await almacen.guardarVerificacion(proyecto.id, registro);
    }

    const items = verificacion.inventario(capitulos, porClave, registro);
    return { items, recuento: verificacion.recuento(items), aplicadas, rechazadas };
  });
}

/**
 * Cero citas inventadas y cifras de datos reales: lo que se le dice a Claude
 * nada más guardar un capítulo, para que lo arregle en ese momento y no el día
 * de entregar. Devuelve líneas de aviso; vacío si no hay nada.
 */
async function controlAlGuardar(userId, productCode, capitulo) {
  // Solo el artículo empírico (ver `verificaCitas`): la tesis se queda como estaba.
  if (!verificaCitas(productCode)) return [];
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return [];
  const texto = await almacen.leer(proyecto.id, capitulo);
  if (!texto || texto.trim() === '') return [];

  const avisos = [];
  const claves = citas.clavesDe(texto);
  const fuentes = claves.length > 0 ? await referenceService.porClaves(claves, userId) : [];
  const porClave = new Map(fuentes.map((f) => [f.ref, f]));

  const rotas = claves.filter((clave) => !porClave.has(clave));
  if (rotas.length > 0) {
    avisos.push(
      `CLAVES QUE NO CORRESPONDEN A NINGUNA FUENTE (${rotas.length}): ${rotas.join(', ')}. En el Word ` +
        'salen como «CITA SIN LOCALIZAR». Cámbialas por una fuente de "buscar_fuentes" o quítalas.',
    );
  }

  const esResultados = CAPITULOS_DE_RESULTADOS.includes(capitulo);
  const revisado = evidencia.revisarCapitulo({ titulo: capitulo, texto, datosPropios: esResultados }, porClave);
  if (revisado.citasAMano.length > 0) {
    avisos.push(
      `CITAS ESCRITAS A MANO (${revisado.citasAMano.length}), sin clave: nadie ha comprobado que existan. ` +
        'Busca cada una con "buscar_fuentes" y cámbiala por su clave; si no aparece, díselo al autor y ' +
        'quítala. Primeras: ' +
        revisado.citasAMano.slice(0, 3).map((a) => `«${a.frase}»`).join(' · '),
    );
  }

  if (esResultados) {
    const etapa = proyecto.stages.find((e) => e.skillCode === capitulo);
    const guardadas = etapa?.datos?.resultados ?? [];
    const consola = (await almacen.leerAnalisis(proyecto.id, capitulo, 'salida')) ?? '';
    const estadisticas = cifras.cifrasDe(texto).filter((c) => !c.esUmbral);

    if (estadisticas.length > 0 && guardadas.length === 0 && consola.trim() === '') {
      avisos.push(
        `ESTE CAPÍTULO REPORTA ${estadisticas.length} CIFRAS Y NO HAY NINGÚN ANÁLISIS GUARDADO. Nada ` +
          'prueba que salgan de sus datos. Corre el análisis con "trabajar_en_r" o guarda lo que le ' +
          'devolvió su programa con "guardar_analisis", y escribe solo esas cifras.',
      );
    } else {
      const sueltas = cifras.sinRespaldo(texto, guardadas, consola);
      if (sueltas.length > 0) {
        avisos.push(
          `CIFRAS QUE NO SALEN DEL ANÁLISIS (${sueltas.length}): ` +
            sueltas.slice(0, 8).map((x) => `${x.bruto} («…${x.contexto}…»)`).join(' · ') +
            '. Compruébalas con "ver_analisis": o falta anotarlas, o ese número no lo devolvió ninguna ' +
            'prueba y hay que corregirlo.',
        );
      }
    }
  }

  if (claves.length > rotas.length && !esquemaDeCapitulos.NUNCA_EN_EL_DOCUMENTO.has(capitulo)) {
    const registro = await almacen.leerVerificacion(proyecto.id);
    const items = verificacion.inventario([{ code: capitulo, titulo: capitulo, texto }], porClave, registro);
    const c = verificacion.recuento(items);
    const faltan = c.porLeer + c.no_lo_dice;
    if (faltan > 0) {
      avisos.push(
        `${faltan} de las ${c.total} fuentes citadas aquí no las ha verificado el autor. Cuando dé el ` +
          'capítulo por bueno, ábrele "verificar_citas" con este capítulo para que las lea.',
      );
    }
  }

  return avisos;
}

/**
 * Guarda la plantilla de la facultad del tesista.
 *
 * Del .docx solo se queda el formato. Ver `project.plantilla` para el
 * porqué: lo que no se guarda no se puede filtrar, y esos archivos suelen venir
 * con la tesis de otro dentro.
 */
async function guardarPlantilla({ userId, productCode, buffer, nombre, desdeSuWord = false }) {
  // Solo con licencia vigente de ese método, y antes de abrir el archivo. Sin
  // esto una cuenta sin comprar nada creaba el proyecto de cualquier método, y
  // con él ya podía subir documentos de 40 MB: el proyecto existía.
  const conLicencia = await projectRepository.productosConLicencia(userId);
  if (!conLicencia.includes(productCode)) return null;

  // Con el formato del cuerpo y de los títulos como se ven: muchas plantillas
  // los ponen párrafo a párrafo y no en sus estilos, que es lo que lee nuestro Word.
  const { xml, cambios } = plantilla.estilosParaGuardar(buffer, desdeSuWord ? { maximo: Infinity } : {});
  const pagina = plantilla.extraerPagina(buffer);
  // Si la portada no trae marcas, se buscan solas dónde van sus datos.
  // El tipo decide qué etiquetas se buscan en la portada: un informe tiene curso,
  // docente e integrantes donde una tesis tiene asesor.
  // Y en un informe, el ámbito: una portada de empresa lleva empresa, destinatario
  // y quién lo prepara. La Fase 0 guarda el ámbito antes de pedir la plantilla.
  const tipo = perfilDe(productCode).tipo;
  const ambito =
    tipo === 'informe' && esDeEmpresa((await projectRepository.buscar(userId, productCode))?.fichaInforme)
      ? 'empresa'
      : null;
  const partes = await portadaAuto.prepararPortada(partesDePlantilla.extraer(buffer), { tipo, ambito });

  const proyecto = await projectRepository.asegurar(userId, productCode);
  await almacen.guardarPlantilla(proyecto.id, xml);
  await almacen.guardarPagina(proyecto.id, pagina);
  await almacen.guardarPartes(proyecto.id, partes, partesDePlantilla.resumen(partes));
  await projectRepository.marcarPlantilla(proyecto.id, nombre ?? null);

  const estilos = plantilla.estilosQueTrae(xml);
  return { estilos, mensaje: mensajeDePlantilla(estilos.length, pagina, partes, cambios) };
}

/**
 * Cómo empieza el nombre del formato tomado de su propio Word. Lo distingue de
 * una plantilla de la universidad (que manda siempre) y de los ajustes del chat.
 */
const FORMATO_DE_SU_WORD = 'De su avance';

const esFormatoDeSuWord = (nombre) => String(nombre ?? '').startsWith(FORMATO_DE_SU_WORD);

/**
 * El formato del avance (o del documento) que sube el tesista, puesto como el
 * de su proyecto cuando todavía no tiene otro.
 *
 * Quien ya escribe sobre la plantilla de su universidad sube ese Word, y su
 * tesis tiene que salir como él la ve, no en el formato por defecto. Nunca
 * reemplaza una plantilla subida ni los ajustes pedidos en el chat; un avance
 * más nuevo sí reemplaza al formato de uno anterior. Un Word sin formato
 * (recién abierto, en Calibri 11) no se toma: ver `plantilla.formatoPropio`.
 *
 * Nunca hace fallar la subida: devuelve `{ tomado, porque }`.
 */
async function formatoDesdeSuWord({ userId, productCode, buffer, nombre }) {
  try {
    const proyecto = await projectRepository.buscar(userId, productCode);
    if (proyecto?.plantillaAt && !esFormatoDeSuWord(proyecto.plantillaNombre)) {
      return { tomado: false, porque: 'ya-tiene', nombre: proyecto.plantillaNombre };
    }

    const { propio, cuerpo } = plantilla.formatoPropio(buffer);
    if (!propio) return { tomado: false, porque: 'sin-formato', cuerpo };

    const nombreDelFormato = `${FORMATO_DE_SU_WORD}${nombre ? ` «${String(nombre).slice(0, 150)}»` : ''}`;
    const guardada = await guardarPlantilla({ userId, productCode, buffer, nombre: nombreDelFormato, desdeSuWord: true });
    if (!guardada) return { tomado: false, porque: 'sin-licencia' };
    return { tomado: true, nombre: nombreDelFormato, cuerpo };
  } catch (error) {
    logger.warn({ err: error, userId, productCode }, 'No se pudo tomar el formato de su Word');
    return { tomado: false, porque: 'no-se-pudo' };
  }
}

/** La frase que se le dice al tesista sobre el formato al subir su Word. */
function mensajeDeFormatoDeSuWord(formato) {
  if (!formato) return '';
  if (formato.tomado) {
    const c = formato.cuerpo;
    const detalle = c?.fuente
      ? ` (${c.fuente} ${c.puntos}${c.interlineado ? `, interlineado ${String(c.interlineado).replace('.', ',')}` : ''})`
      : '';
    return (
      ` Tu Word ya traía su formato${detalle}: tu tesis saldrá con él, con sus márgenes, encabezados y portada, ` +
      'y no con el formato por defecto. Si tu universidad te dio una plantilla oficial, súbela y mandará esa.'
    );
  }
  if (formato.porque === 'sin-formato') {
    return (
      ' Tu Word no trae un formato propio (parece el de fábrica de Word), así que tu tesis sigue con el ' +
      'formato por defecto. Si tu universidad tiene una plantilla, pídele a Claude el enlace para subirla.'
    );
  }
  return '';
}

/** Qué se tomó de la plantilla, dicho de forma que se pueda comprobar en el Word. */
function mensajeDePlantilla(cuantosEstilos, pagina, partes, cambios = []) {
  const r = partesDePlantilla.resumen(partes);
  const tomado = [
    `${cuantosEstilos} estilos`,
    pagina?.margen ? 'sus márgenes' : null,
    r.numeracion ? 'la numeración de sus títulos' : null,
    r.encabezado ? 'su encabezado' : null,
    r.pie ? 'su pie de página' : null,
    r.portada
      ? r.camposDePortada.length > 0
        ? `su portada, que llenaremos con tu ${enLista(r.camposDePortada.map((c) => NOMBRE_DE_CAMPO[c]))}`
        : 'su portada'
      : null,
  ].filter(Boolean);

  let mensaje = `Plantilla guardada, con ${enLista(tomado)}. Tu próxima descarga saldrá con ese formato.`;
  if (cambios.length > 0) {
    const frase = enLista(cambios);
    mensaje += ` Además, ${frase}.`;
  }

  if (r.portadaSinMarcas) {
    mensaje +=
      ' No reconocimos los datos de su portada, así que tu Word sale con nuestra portada y sus estilos.';
  } else if (!r.portada) {
    mensaje +=
      ' No encontramos dónde termina su portada, así que tu Word saldrá con la nuestra. ' +
      'Si tu formato trae una, pon un salto de página (Ctrl + Enter) al final de la portada y vuelve a subirlo.';
  }
  return mensaje;
}

const NOMBRE_DE_CAMPO = {
  titulo: 'título',
  autor: 'nombre',
  asesor: 'asesor',
  carrera: 'carrera',
  grado: 'grado',
  anio: 'año',
  curso: 'curso',
  docente: 'docente',
  integrantes: 'integrantes',
  cicloSeccion: 'ciclo y sección',
  empresa: 'empresa',
  destinatario: 'destinatario',
  preparadoPor: 'nombre',
  cargo: 'cargo',
  periodo: 'periodo',
};

/** «a, b y c». */
function enLista(cosas) {
  return cosas.length > 1 ? `${cosas.slice(0, -1).join(', ')} y ${cosas.at(-1)}` : (cosas[0] ?? '');
}

/**
 * La plantilla, como la enseña el panel.
 *
 * Lee el resumen pequeño, no las partes: esas llevan las imágenes en base64 y
 * el panel lo abre cualquiera que entre en su perfil. Sin resumen, la plantilla
 * se subió antes de que se tomaran portada, encabezado y demás: el panel le
 * pide que la vuelva a subir.
 */
async function plantillaDelPanel(proyecto) {
  const resumen = await almacen.leerResumenDePlantilla(proyecto.id).catch(() => null);
  return {
    nombre: proyecto.plantillaNombre,
    desde: proyecto.plantillaAt,
    completa: Boolean(resumen),
    portada: Boolean(resumen?.portada),
    camposDePortada: resumen?.camposDePortada ?? [],
  };
}

/**
 * Deja de usar la portada de su plantilla y vuelve la nuestra.
 *
 * Para cuando la detección se equivocó. Lo demás de la plantilla —estilos,
 * márgenes, encabezado— se queda.
 */
async function quitarPortadaDePlantilla(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return false;

  const partes = await almacen.leerPartes(proyecto.id);
  if (!partes?.portada) return false;

  partes.portada = null;
  partes.camposDePortada = [];
  partesDePlantilla.podarMedios(partes);
  await almacen.guardarPartes(proyecto.id, partes, partesDePlantilla.resumen(partes));
  return true;
}

/**
 * Cambia el asesor desde el panel.
 *
 * Como la norma: sobre el proyecto que haya, o creándolo si tiene licencia
 * vigente de ese método. Devuelve el asesor que queda, o null sin licencia.
 */
async function cambiarAsesor({ userId, productCode, asesor }) {
  const actual = await projectRepository.buscar(userId, productCode);
  if (!actual) {
    const conLicencia = await projectRepository.productosConLicencia(userId);
    if (!conLicencia.includes(productCode)) return null;
  }

  const proyecto = await projectRepository.asegurar(userId, productCode, { asesor });
  return proyecto.asesor ?? '';
}

/**
 * Copia al almacén los PNG que tenga ahora la sesión de R.
 *
 * Se llama al guardar un análisis, que es cuando la sesión está recién usada y
 * las figuras existen. Nunca puede hacer fallar el guardado: si el motor de R
 * está apagado o la sesión ya no está, no se archiva nada y el análisis se
 * guarda igual.
 */
async function archivarFiguras(proyectoId) {
  try {
    // eslint-disable-next-line global-require
    const rService = require('../r/r.service');
    const figuras = await rService.figurasDeSesion(proyectoId);
    for (const [nombre, bytes] of figuras) {
      if (!almacen.figuraValida(nombre)) continue;
      await almacen.guardarFigura(proyectoId, nombre, bytes);
    }
    return figuras.size;
  } catch (error) {
    logger.warn({ err: error, proyectoId }, 'No se pudieron archivar las figuras de la sesión de R');
    return 0;
  }
}

/**
 * Las figuras que pide el texto, leídas de la sesión de R del proyecto.
 *
 * POR QUÉ DE AHÍ
 * --------------
 * Cuando el análisis se corrió en el servidor, los PNG ya están ahí: los dibujó
 * R en la carpeta de la sesión, y el informe de R lleva incrustándolos desde
 * que existe. El Word de la tesis, en cambio, dejaba SIEMPRE una marca amarilla
 * para que el tesista pegara a mano una imagen que el servidor acababa de
 * dibujar. Esto es lo que cierra ese absurdo.
 *
 * Lo que no esté —quien analizó en SPSS o en Excel, o una foto suya— sigue
 * saliendo como la marca, que es lo que había para todas.
 *
 * SE PIDE TARDE Y A PROPÓSITO
 * ---------------------------
 * `r.service` depende de este módulo, así que aquí se pide cuando hace falta y
 * no al cargar el archivo: los dos están enteros para cuando alguien descarga
 * un Word. Y si el motor de R está apagado o la sesión ya no existe, no puede
 * dejar a nadie sin su documento: se anota y salen las marcas.
 */
async function figurasDeLaSesion(sesion, capitulos) {
  const nombres = [...new Set(capitulos.flatMap((c) => documento.figurasDe(c.texto)))];
  if (nombres.length === 0) return null;

  const figuras = new Map();

  // 1. El archivo del proyecto. Es la fuente buena: dura lo que dura la tesis,
  //    y no depende de que el motor de R esté encendido ni de que la sesión
  //    siga viva. Un Word descargado hoy y otro dentro de seis meses salen
  //    iguales, que es lo que se rompía antes.
  for (const nombre of nombres) {
    if (!almacen.figuraValida(nombre)) continue;
    const bytes = await almacen.leerFigura(sesion, nombre).catch(() => null);
    if (bytes) figuras.set(nombre, bytes);
  }

  // 2. Lo que falte, de la sesión viva; y se archiva al pasar, para que la
  //    próxima descarga ya no dependa de ella. Cubre los análisis anteriores a
  //    que esto existiera, mientras su sesión aguante.
  const faltan = nombres.filter((n) => !figuras.has(n));
  if (faltan.length > 0) {
    try {
      // eslint-disable-next-line global-require
      const rService = require('../r/r.service');
      for (const nombre of faltan) {
        // En la raíz, o en `graficos/`, que es donde un script las suele dejar.
        const bytes =
          (await rService.leerArchivoDeSesion(sesion, nombre)) ??
          (await rService.leerArchivoDeSesion(sesion, `graficos/${nombre}`));
        if (!bytes) continue;
        figuras.set(nombre, bytes);
        if (almacen.figuraValida(nombre)) {
          await almacen.guardarFigura(sesion, nombre, bytes).catch(() => {});
        }
      }
    } catch (error) {
      logger.warn({ err: error, sesion }, 'No se pudieron leer las figuras de la sesión de R');
    }
  }

  // 3. Y lo que siga faltando, de las imágenes del Word que subió. Ahí el
  //    nombre no sirve, lo inventó Claude: se busca por el título del rótulo.
  const pendientes = nombres.filter((n) => !figuras.has(n));
  if (pendientes.length > 0) {
    try {
      const delAvance = await almacen.leerFigurasDeAvance(sesion);
      const titulos = new Map();
      for (const c of capitulos) {
        for (const [nombre, titulo] of documento.titulosDeFiguras(c.texto)) {
          if (!titulos.has(nombre)) titulos.set(nombre, titulo);
        }
      }
      for (const nombre of pendientes) {
        const archivo = figurasDelAvance.archivoDe(delAvance, titulos.get(nombre));
        const bytes = archivo && almacen.figuraValida(archivo) ? await almacen.leerFigura(sesion, archivo) : null;
        if (bytes) figuras.set(nombre, bytes);
      }
    } catch (error) {
      logger.warn({ err: error, sesion }, 'No se pudieron leer las figuras del avance subido');
    }
  }

  return figuras.size > 0 ? figuras : null;
}

/**
 * Fija los capítulos del documento tal como los numera su facultad.
 *
 * Devuelve, además del esquema guardado, lo que hay que decirle al tesista: las
 * fases con texto que el esquema no nombra —que salen igual, al final— y los
 * capítulos propios que se han quedado sin sitio pero conservan su texto.
 * Ninguna de las dos cosas impide guardar: avisar y dejar el texto donde está
 * es mejor que rechazar el esquema entero por un capítulo suelto.
 */
async function guardarEsquema({ userId, productCode, capitulos }) {
  const [actual, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  const conTexto = new Set(
    (actual?.stages ?? []).filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );

  const esquema = esquemaDeCapitulos.normalizar(
    { capitulos },
    { catalogo, anterior: actual?.esquema, conTexto },
  );

  const proyecto = await projectRepository.asegurar(userId, productCode, { esquema });
  const { sobrantes } = esquemaDeCapitulos.capitulosDelDocumento({ esquema, catalogo, conTexto });
  const huerfanos = [...conTexto].filter(
    (clave) =>
      esquemaDeCapitulos.esClavePropia(clave) && !esquema.capitulos.some((c) => c.clave === clave),
  );

  return { esquema: proyecto.esquema, catalogo, sobrantes, huerfanos };
}

/** Vuelve a la estructura del método. El texto guardado no se toca. */
async function quitarEsquema({ userId, productCode }) {
  const actual = await projectRepository.buscar(userId, productCode);
  if (!actual?.esquema) return false;
  await projectRepository.asegurar(userId, productCode, { esquema: {} });
  return true;
}

/**
 * El capítulo de esa clave que no está en el catálogo: una sección aparte del
 * informe o un capítulo propio del reglamento de su facultad.
 *
 * La consulta a la base solo se hace con una clave propia («propio-…»): las del
 * método y las del informe se resuelven sin tocar la base, que es lo que pasa
 * casi siempre.
 */
async function seccionDelDocumento(userId, productCode, clave) {
  const aparte = seccionAparte(productCode, clave);
  if (aparte) return aparte;
  if (!esquemaDeCapitulos.esClavePropia(clave)) return null;

  const proyecto = await projectRepository.buscar(userId, productCode);
  return esquemaDeCapitulos.capituloPropio(proyecto?.esquema, clave);
}

/**
 * Cambia el autor del proyecto desde el panel.
 * Si no se especifica, queda nulo y se usa la cuenta como respaldo.
 */
async function cambiarAutor({ userId, productCode, autor }) {
  const actual = await projectRepository.buscar(userId, productCode);
  if (!actual) {
    const conLicencia = await projectRepository.productosConLicencia(userId);
    if (!conLicencia.includes(productCode)) return null;
  }

  const proyecto = await projectRepository.asegurar(userId, productCode, { autor });
  return proyecto.autor ?? '';
}

/** ¿Sigue mandando la fase que eligió? Solo si existe en el método y no está cerrada. */
function retomarVigente(fases, retomarEn) {
  const elegida = retomarEn ? fases.find((e) => e.code === retomarEn) : null;
  return Boolean(elegida && elegida.estado !== 'LISTO');
}

/**
 * Elige desde el panel por qué fase retomar. Nulo vuelve a la de siempre.
 *
 * Solo una fase del método que no esté cerrada: las herramientas de apoyo no
 * son un sitio donde «quedarse», y una fase LISTA no se retoma. Devuelve el
 * proyecto del panel ya recalculado, o `{ error }` con el motivo.
 */
async function cambiarRetomar({ userId, productCode, capitulo }) {
  const actual = await projectRepository.buscar(userId, productCode);
  if (!actual) {
    const conLicencia = await projectRepository.productosConLicencia(userId);
    if (!conLicencia.includes(productCode)) return { error: 'sin-proyecto' };
  }

  if (capitulo) {
    const catalogo = await skillService.listCatalog(productCode);
    const fase = catalogo.find((s) => s.code === capitulo && !esApoyo(s.displayName));
    if (!fase) return { error: 'no-es-fase' };
    const etapa = (actual?.stages ?? []).find((e) => e.skillCode === capitulo);
    if (etapa?.estado === 'LISTO') return { error: 'cerrada' };
  }

  const proyecto = actual ?? (await projectRepository.asegurar(userId, productCode));
  await projectRepository.elegirRetomar(proyecto.id, capitulo ?? null);
  return { ok: true };
}

/**
 * Da una fase por terminada desde el panel, o la reabre.
 *
 * Hasta el 27-oct solo la IA podía cerrar una fase, y solo si el tesista se lo
 * decía en el chat. Quien subía su avance veía «En curso · 5995 palabras» y
 * «0 de 9 terminadas» sin saber qué hacer. Reabrir la deja EN_CURSO, no
 * PENDIENTE: el texto guardado sigue ahí. Solo fases del método, como retomar.
 */
async function marcarFase({ userId, productCode, capitulo, terminada }) {
  const actual = await projectRepository.buscar(userId, productCode);
  if (!actual) {
    const conLicencia = await projectRepository.productosConLicencia(userId);
    if (!conLicencia.includes(productCode)) return { error: 'sin-proyecto' };
  }

  const catalogo = await skillService.listCatalog(productCode);
  const fase = catalogo.find((s) => s.code === capitulo && !esApoyo(s.displayName));
  if (!fase) return { error: 'no-es-fase' };

  const proyecto = actual ?? (await projectRepository.asegurar(userId, productCode));
  await projectRepository.guardarEtapa(proyecto.id, capitulo, {
    estado: terminada ? 'LISTO' : 'EN_CURSO',
  });
  return { ok: true, nombre: fase.displayName };
}

/** Cómo figura en el panel el formato hecho solo con indicaciones, sin plantilla subida. */
const FORMATO_POR_INDICACIONES = 'Formato según sus indicaciones';

/**
 * Ajusta el formato con lo que el tesista pidió en el chat (ver
 * `project.plantilla-ajustes`).
 *
 * Sobre su plantilla si la subió; si no, sobre nuestro formato por defecto, que
 * desde ese momento se guarda como si fuera la suya. Devuelve qué se hizo, o
 * null sin licencia vigente de ese método. Lanza `AjusteNoValido` si una medida
 * no tiene sentido.
 */
async function ajustarFormato({ userId, productCode, ajustes }) {
  const conLicencia = await projectRepository.productosConLicencia(userId);
  if (!conLicencia.includes(productCode)) return null;

  const proyecto = await projectRepository.asegurar(userId, productCode);
  const suya = await almacen.leerPlantilla(proyecto.id);
  const base = suya ?? (await documento.hojaDeEstilosPorDefecto());
  const pagina = suya ? await almacen.leerPagina(proyecto.id) : null;

  const r = plantillaAjustes.aplicar(base, pagina, ajustes);

  await almacen.guardarPlantilla(proyecto.id, r.estilos);
  if (r.pagina !== pagina) await almacen.guardarPagina(proyecto.id, r.pagina);
  if (!suya) {
    // Sin partes: portada, encabezado y pie siguen siendo los nuestros. Vacías y
    // no ausentes, para que el panel no le pida volver a subir una plantilla.
    await almacen.guardarPartes(proyecto.id, {}, partesDePlantilla.resumen({}));
    await projectRepository.marcarPlantilla(proyecto.id, FORMATO_POR_INDICACIONES);
  }
  return { hecho: r.hecho, sobreSuPlantilla: Boolean(suya) };
}

async function quitarPlantilla(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return false;

  await almacen.borrarPlantilla(proyecto.id);
  await projectRepository.marcarPlantilla(proyecto.id, null);
  return true;
}

/**
 * Cuántas veces puede empezar de cero cada tesis. Es para cuando le cambian el
 * tema, no para ir probando: sin tope, vaciar y volver a empezar sirve para
 * escribir varias tesis con una sola licencia.
 */
const MAX_REINICIOS = 3;

/**
 * Empezar de cero: el proyecto vuelve al comienzo.
 *
 * Se vacía, no se borra. Sin fila el panel no enseña el método —así distingue
 * «no ha empezado»—, y quien pulsa «empezar de cero» espera ver sus fases otra
 * vez en blanco, no que su tesis desaparezca de la pantalla.
 *
 * Primero el disco y luego la base. El proyecto conserva su identificador, así
 * que un capítulo o un análisis que sobreviviera en disco volvería a aparecerle
 * al conector. Si el disco falla se avisa y no se toca la base; repetirlo es
 * seguro, porque borrar lo ya borrado no falla.
 *
 * La licencia no se toca, ni la conexión con Zotero: lo que se borra es el
 * trabajo, no el acceso.
 */
async function reiniciarProyecto(userId, productCode, { esAdmin = false } = {}) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return { error: 'sin-proyecto' };

  // El tope es por tesis y no se repone. El administrador no lo tiene: prueba
  // el método de arriba abajo una y otra vez.
  if (!esAdmin && !(await projectRepository.apartarReinicio(proyecto.id, MAX_REINICIOS))) {
    return { error: 'sin-reinicios' };
  }

  try {
    await almacen.borrarProyecto(proyecto.id);
    await projectRepository.reiniciar(proyecto.id);
  } catch (err) {
    if (!esAdmin) await projectRepository.devolverReinicio(proyecto.id);
    throw err;
  }

  const usados = esAdmin ? proyecto.reinicios ?? 0 : (proyecto.reinicios ?? 0) + 1;
  logger.warn(
    { userId, productCode, projectId: proyecto.id, reinicios: usados },
    'Proyecto reiniciado por su dueño',
  );
  return { restantes: esAdmin ? null : Math.max(0, MAX_REINICIOS - usados) };
}

/**
 * Otra tesis del mismo método, que pasa a ser la activa.
 *
 * Solo con licencia vigente de ese método, igual que al elegir la norma desde
 * un panel en blanco. Además, o es administrador, o un administrador le
 * encendió «varias tesis» en esa licencia desde la ficha del acceso.
 *
 * Devuelve `{ tesis }`, o `{ error: 'sin-licencia' | 'sin-permiso' }`.
 */
async function crearTesis({ userId, productCode, nombre, esAdmin = false }) {
  const conLicencia = await projectRepository.productosConLicencia(userId);
  if (!conLicencia.includes(productCode)) return { error: 'sin-licencia' };

  if (!esAdmin) {
    const conPermiso = await projectRepository.productosConVariasTesis(userId);
    if (!conPermiso.includes(productCode)) return { error: 'sin-permiso' };
  }

  const tesis = await projectRepository.crearTesis(userId, productCode, nombre);
  logger.info({ userId, productCode, projectId: tesis.id }, 'Tesis adicional creada');
  return { tesis };
}

/** Deja activa una de sus tesis. Falso si no es suya o no existe. */
async function activarTesis({ userId, productCode, id }) {
  return (await projectRepository.activarTesis(userId, productCode, id)) > 0;
}

/**
 * Borra una tesis entera, no la vacía: capítulos, análisis, plantilla y la fila.
 *
 * Solo si le queda otra. La última se vacía con «empezar de cero», que deja el
 * método con sus fases en blanco; borrarla sin más haría lo mismo pero por otro
 * camino, y dos caminos para lo mismo acaban comportándose distinto.
 *
 * Primero el disco y luego la base, por lo mismo que al reiniciar.
 *
 * Devuelve 'no-existe', 'unica' o 'borrada'.
 */
async function eliminarTesis({ userId, productCode, id }) {
  const tesis = await projectRepository.buscarTesis(userId, productCode, id);
  if (!tesis) return 'no-existe';
  if ((await projectRepository.contarTesis(userId, productCode)) < 2) return 'unica';

  await almacen.borrarProyecto(tesis.id);
  await projectRepository.eliminarTesis(userId, productCode, tesis.id);

  logger.warn({ userId, productCode, projectId: tesis.id }, 'Tesis borrada por su dueño');
  return 'borrada';
}

/** Cuándo se activó, en milisegundos. Sin fecha cuenta como la más antigua. */
function momentoDeActivacion(proyecto) {
  const fecha = proyecto.activadaAt ? new Date(proyecto.activadaAt).getTime() : 0;
  return Number.isNaN(fecha) ? 0 : fecha;
}

/**
 * Una fila por método: la tesis activa y, al lado, la lista de todas.
 *
 * La activa es la de activación más reciente, con el mismo criterio que
 * `projectRepository.buscar`: el panel tiene que enseñar la misma que usa el
 * conector.
 */
function agruparPorMetodo(guardados) {
  const porMetodo = new Map();
  for (const proyecto of guardados) {
    const grupo = porMetodo.get(proyecto.productCode) ?? [];
    grupo.push(proyecto);
    porMetodo.set(proyecto.productCode, grupo);
  }

  return [...porMetodo.values()].map((grupo) => {
    const activa = grupo.reduce((mejor, p) => {
      const diferencia = momentoDeActivacion(p) - momentoDeActivacion(mejor);
      if (diferencia !== 0) return diferencia > 0 ? p : mejor;
      return (p.ranura ?? 0) > (mejor.ranura ?? 0) ? p : mejor;
    });

    const tesis = [...grupo]
      .sort((a, b) => (a.ranura ?? 0) - (b.ranura ?? 0))
      .map((p) => ({
        id: p.id,
        nombre: p.nombre ?? null,
        tema: p.tema ?? null,
        activa: p === activa,
        palabras: (p.stages ?? []).reduce((suma, e) => suma + (e.palabras ?? 0), 0),
        updatedAt: p.updatedAt ?? null,
      }));

    return { activa, tesis };
  });
}

/**
 * Las tesis de un método, en su orden y con la activa marcada: lo mismo que
 * enseña el panel en «Qué tesis usar», para que el conector pregunte por la misma lista.
 */
async function tesisDelMetodo(userId, productCode) {
  const guardados = await projectRepository.listarTesis(userId, productCode);
  return guardados.length > 0 ? agruparPorMetodo(guardados)[0].tesis : [];
}

/**
 * Guarda el análisis: el script, lo que devolvió, y las cifras.
 *
 * NO SE EJECUTA NADA AQUÍ. Lo que se guarda llega de «trabajar_en_r» —que corre
 * R dentro de la jaula de infra/r/, nunca en este proceso— o del RStudio del
 * propio tesista, pegado en la conversación.
 *
 * Lo que aporta guardarlo: el script queda para poder responder, dentro de un
 * año, «¿de dónde salió este 0,42?», y las cifras quedan para que el repaso
 * pueda comprobar que ningún número del capítulo se escribió solo.
 */
function guardarAnalisis(argumentos) {
  return enSerie(claveDeProyecto(argumentos), () => guardarAnalisisEnSuTurno(argumentos));
}

async function guardarAnalisisEnSuTurno({
  userId,
  productCode,
  capitulo,
  script,
  salida,
  resultados,
  reemplazar = false,
}) {
  const proyecto = await projectRepository.asegurar(userId, productCode);

  const escritos = await almacen.guardarAnalisis(proyecto.id, capitulo, { script, salida });

  // Y las figuras que dibujó R, mientras la sesión todavía existe. Es lo único
  // del análisis que no se puede volver a sacar: el script y la consola son
  // texto que ya está aquí, pero un PNG que se va con la sesión se pierde, y
  // el Word de esa tesis sale con la marca en su lugar para siempre.
  await archivarFiguras(proyecto.id);

  /**
   * Las cifras SE SUMAN a las que ya había; no las sustituyen.
   *
   * Sustituían, y la propia herramienta pide lo contrario: «si vas a escribir
   * un número que falte, guárdalo antes». Un asistente que la obedecía borraba
   * con esa cifra todas las anteriores. Para empezar de cero está `reemplazar`,
   * y hay que pedirlo.
   */
  let guardadas = 0;
  let cifras = null;

  if (Array.isArray(resultados) && resultados.length > 0) {
    const actual = await projectRepository.buscar(userId, productCode);
    const previa = (actual?.stages ?? []).find((e) => e.skillCode === capitulo);
    cifras = etapas.acumular(capitulo, 'resultados', previa?.datos?.resultados, resultados, {
      reemplazar,
    });

    // Si todo lo que llegó ya estaba, no hay nada que escribir.
    if (cifras && (cifras.nuevas > 0 || cifras.sustituidas > 0)) {
      await projectRepository.guardarEtapa(proyecto.id, capitulo, {
        datos: etapas.fusionar(previa?.datos, { resultados: cifras.lista }),
        estado: (previa?.estado ?? 'PENDIENTE') === 'PENDIENTE' ? 'EN_CURSO' : undefined,
      });
    }
    guardadas = cifras ? cifras.nuevas : 0;
  }

  return { escritos, guardadas, cifras };
}

/**
 * El análisis que el tesista manda desde la página de R.
 *
 * Es `guardarAnalisis` con dos diferencias. El capítulo lo decide el método,
 * no quien lo manda. Y no llegan cifras: la web no sabe cuáles de todos los
 * números de la consola van al texto —eso lo decide Claude al leerlo, y las
 * guarda él—.
 *
 * Quién puede mandarlo NO se comprueba aquí sino en la ruta, contra sus
 * licencias. Este servicio no carga el de licencias a propósito: lo usan una
 * docena de pruebas que no tienen base de datos.
 */
async function recibirAnalisis({ userId, productCode, script, salida, bibliografico = false }) {
  const capitulo = bibliografico ? await capituloDeMapeo(productCode) : await capituloDeResultados(productCode);
  if (!capitulo) return null;

  const { escritos } = await guardarAnalisis({ userId, productCode, capitulo, script, salida });
  return { capitulo, escritos };
}

/**
 * El análisis guardado de un capítulo, para dárselo al asistente.
 *
 * Sin capítulo, el de resultados del método, que es donde cae lo que llega de
 * la web. Van también las cifras ya guardadas, para que sepa qué le falta por
 * sacar y no vuelva a guardar las que ya estaban.
 *
 * Devuelve null si no hay nada: un análisis vacío presentado como tal invitaría
 * a redactar resultados sin números.
 */
async function leerAnalisis(userId, productCode, capitulo) {
  const cargado = await cargarAnalisis(userId, productCode, capitulo);
  if (!cargado) return null;

  return {
    capitulo: cargado.capitulo,
    script: cargado.script,
    salida: cargado.salida,
    cifras: cargado.cifras,
  };
}

/**
 * La carga de verdad, con el proyecto dentro.
 *
 * Sale de `leerAnalisis` para que `consultarAnalisis` tenga el `projectId` sin
 * volver a preguntarle a la base: la fecha se saca del archivo con un stat, y
 * sin esto habría que leer el proyecto dos veces en la misma llamada.
 *
 * `leerAnalisis` se queda con su firma y sus cuatro campos exactos, que es lo
 * que esperan sus consumidores.
 */
async function cargarAnalisis(userId, productCode, capitulo) {
  const clave = capitulo || (await capituloDeResultados(productCode));
  if (!clave) return null;

  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;

  const [script, salida] = await Promise.all([
    almacen.leerAnalisis(proyecto.id, clave, 'script'),
    almacen.leerAnalisis(proyecto.id, clave, 'salida'),
  ]);
  if (!script && !salida) return null;

  const etapa = proyecto.stages.find((e) => e.skillCode === clave);
  return {
    proyectoId: proyecto.id,
    capitulo: clave,
    script,
    salida,
    cifras: etapa?.datos?.resultados ?? [],
  };
}

/**
 * El aviso que evita que el índice se lea como si fuera el resultado.
 *
 * Va en el resumen y no solo en la descripción de la herramienta porque es la
 * confusión que más caro sale: «pearson 72-81» no dice que r = 0,51, y un
 * asistente que redacte desde el índice escribiría una cifra que no ha leído.
 */


/**
 * Lo que `ver_analisis` le entrega al asistente.
 *
 * Lee el análisis UNA vez y decide qué devolver. Sin argumentos, el panorama;
 * con `bloque` o con un tramo, esa parte. `leerAnalisis` se queda como estaba:
 * la usan las pruebas y su forma es un contrato.
 *
 * Devuelve null solo cuando no hay análisis, para que quien llama dé su propio
 * mensaje.
 */
async function consultarAnalisis(userId, productCode, { capitulo, bloque, desde, hasta } = {}) {
  const leido = await cargarAnalisis(userId, productCode, capitulo);
  if (!leido) return null;

  const salida = leido.salida ?? '';

  if (bloque === 'script') {
    return leido.script
      ? `SCRIPT DE R · ${leido.capitulo} · ${cuantasLineas(leido.script)} líneas\n\n${leido.script}`
      : 'No se guardó el script de este análisis, solo la salida de la consola.';
  }

  if (bloque === 'todo') {
    return salida
      ? `CONSOLA COMPLETA · ${leido.capitulo} · ${cuantasLineas(salida)} líneas\n\n${salida}`
      : 'No se guardó la salida de la consola de este análisis, solo el script.';
  }

  if (bloque) {
    // Gana sobre el tramo: pedir las dos cosas tiene una lectura obvia, y
    // rechazarlo obligaría a un viaje más por nada.
    const texto = bloqueDeAnalisis(salida, bloque);
    return desde !== undefined || hasta !== undefined
      ? `${texto}\n\n(Mandaste también un tramo de líneas; te doy el bloque, que es más preciso.)`
      : texto;
  }

  if (desde !== undefined || hasta !== undefined) {
    return tramoDeAnalisis(salida, desde ?? 1, hasta ?? (desde ?? 1) + bloques.MAXIMO_LINEAS - 1);
  }

  let fecha = null;
  try {
    fecha = await almacen.fechaDeAnalisis(leido.proyectoId, leido.capitulo);
  } catch {
    // Sin fecha se vive: el resumen la omite y no se cae por un stat.
  }

  return resumenDeAnalisis({ ...leido, fecha });
}

/**
 * El repaso completo antes de entregar.
 *
 * Reúne en un sitio lo que ya saben los otros módulos —qué está escrito, qué
 * campos hay, qué citas resuelven, qué afirmaciones tienen respaldo— y coteja la
 * tesis consigo misma. No lee la tesis: la compara con lo que ella misma dice
 * que iba a hacer.
 */
async function auditar(userId, productCode) {
  const [proyecto, catalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    skillService.listCatalog(productCode),
  ]);

  if (!proyecto) return null;

  const conTexto = new Set(
    proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode),
  );

  const capitulos = [];
  for (const skill of conSeccionesAparte(productCode, catalogo, { esquema: proyecto.esquema, conTexto })) {
    if (!conTexto.has(skill.code)) continue;
    const texto = await almacen.leer(proyecto.id, skill.code);
    if (texto && texto.trim() !== '') {
      capitulos.push({ code: skill.code, titulo: skill.displayName, texto });
    }
  }

  const claves = [...new Set(capitulos.flatMap((c) => citas.clavesDe(c.texto)))];
  const fuentes = await referenceService.porClaves(claves, userId);
  const porClave = new Map(fuentes.map((f) => [f.ref, f]));
  const citasRotas = claves.filter((clave) => !porClave.has(clave));

  const informe =
    capitulos.length > 0 ? evidencia.revisar(capitulos, porClave) : { capitulos: [], total: {} };

  // A cada etapa se le adjunta lo que le falta de las anteriores, para que la
  // auditoría no tenga que volver a saber cómo se calcula eso.
  const porEtapa = datosPorEtapa(proyecto);
  const conFaltas = proyecto.stages.map((e) => ({
    ...e,
    faltan: etapas.queFalta(e.skillCode, porEtapa),
  }));

  // La consola de R, como segunda fuente de respaldo para las cifras del texto.
  // La lista de `guardar_analisis` es una curación a mano y siempre se queda
  // corta: los mínimos y máximos de la tabla de descriptivos y los grados de
  // libertad de las t salían marcados como inventados estando impresos aquí.
  const claveResultados = await capituloDeResultados(productCode);
  const consola = claveResultados
    ? (await almacen.leerAnalisis(proyecto.id, claveResultados, 'salida')) ?? ''
    : '';

  // Lo que el autor ya leyó y confirmó (ver `project.verificacion`). Solo en el
  // artículo empírico, que además exige el análisis guardado (ver `verificaCitas`).
  const conVerificacion = verificaCitas(productCode);
  // Sin la Ficha ni la Matriz, como en "verificar_citas": el repaso contaba
  // como «no leídas» sus citas, que no van al artículo (E2E del 7-nov-2026).
  const verificadas = conVerificacion
    ? verificacion.inventario(
        capitulos.filter((c) => !esquemaDeCapitulos.NUNCA_EN_EL_DOCUMENTO.has(c.code)),
        porClave,
        await almacen.leerVerificacion(proyecto.id),
      )
    : [];

  return auditoria.auditar({
    proyecto,
    catalogo,
    etapas: conFaltas,
    capitulos,
    evidencia: informe,
    citasRotas,
    consola,
    verificadas,
    exigirAnalisis: conVerificacion,
  });
}

/**
 * Los proyectos del comprador, ya cruzados con el catálogo.
 *
 * El cruce se hace aquí y no en la web a propósito: la web no tiene por qué
 * saber qué capítulos trae cada método ni en qué orden van, y hacerle pedir dos
 * cosas para pintar una sola pantalla es cómo se acaba enseñando una lista
 * incompleta mientras carga la otra.
 */
/**
 * ¿Es una herramienta de apoyo y no una fase del método?
 *
 * Las fases se nombran con su número —«7 · Capítulo IV · Resultados», «Fase 3B —
 * Mapeo bibliométrico»— y las herramientas no: «Humanizador académico». Se
 * separan porque se usan cuando hacen falta, no en orden; contarlas en el avance
 * dejaba a quien terminó los nueve capítulos en «9 de 11», y ponerlas en la fila
 * dejaba al humanizador como «lo siguiente» antes de la fase 0.
 */
function esApoyo(displayName) {
  return !/^\s*(\d|fase\s)/i.test(displayName ?? '');
}

/** La norma de un proyecto, lista para enseñar. Sin elegir, la de por defecto. */
function normaDelProyecto(proyecto) {
  const norma = normas.normaDe(proyecto?.estiloCitas);
  const idioma = normas.idiomaDe(proyecto?.idiomaCitas);

  return {
    estilo: norma.id,
    nombre: norma.nombre,
    familia: norma.familia,
    idioma: idioma.id,
    idiomaNombre: idioma.nombre,
    elegida: Boolean(proyecto?.estiloCitas),
  };
}

/**
 * La norma, dicha para el asistente.
 *
 * Sin elegir se dice así, en vez de callarlo o de poner «APA»: el asistente
 * tiene que saber que nadie la ha decidido para preguntarla antes de que el
 * tesista descargue un Word en una norma que su universidad no acepta.
 */
function lineaDeNorma(proyecto, { empresa = false } = {}) {
  const norma = normaDelProyecto(proyecto);
  if (norma.elegida) return `Norma de citas: ${norma.nombre} (${norma.idiomaNombre})`;
  // En empresa no se pregunta: APA 7 salvo que la empresa pida otra.
  return empresa
    ? `Norma de citas: sin elegir, el Word sale en ${norma.nombre}. No la preguntes: cámbiala solo si la empresa pide otra.`
    : `Norma de citas: sin elegir, el Word sale en ${norma.nombre}. Pregúntale cuál exige su universidad.`;
}

/**
 * El formato de la universidad, dicho para el asistente.
 *
 * Sin subir se dice qué hacer, como con la norma: el recuadro del perfil ya no
 * existe, así que si Claude no lo pregunta, nadie lo sube y la tesis sale en el
 * formato por defecto sin que el tesista sepa que podía ser otro.
 */
function lineaDeFormato(proyecto, { empresa = false, conBiblioteca = false } = {}) {
  if (proyecto?.plantillaAt && esFormatoDeSuWord(proyecto.plantillaNombre)) {
    return (
      `Formato ${empresa ? 'de la empresa' : 'de la universidad'}: tomado del Word que subió ` +
      `(${proyecto.plantillaNombre}), que ya venía con su formato; su Word sale con él y NO con el formato ` +
      'por defecto. Si menciona que su universidad tiene una plantilla oficial, dale el enlace con ' +
      '"formato_de_la_universidad": la oficial reemplaza a esta.'
    );
  }
  if (proyecto?.plantillaAt) {
    const nombre = proyecto.plantillaNombre ? ` («${proyecto.plantillaNombre}»)` : '';
    return `Formato ${empresa ? 'de la empresa' : 'de la universidad'}: puesto${nombre}. Su Word sale con él.`;
  }
  if (empresa) {
    return (
      'Formato de la empresa: sin subir; el Word sale en el formato por defecto. PREGÚNTALE UNA ' +
      'VEZ si la empresa tiene una plantilla de informes en Word y, si la tiene, dale el enlace ' +
      'para subirla con "formato_de_la_universidad".'
    );
  }
  // En tesis y TSP, primero la biblioteca de formatos (ver `modules/formatos`).
  if (conBiblioteca) {
    return (
      'Formato de la universidad: sin poner; el Word sale en el formato por defecto. ' +
      (proyecto?.universidad
        ? `Llama a "formato_de_la_universidad" con universidad «${proyecto.universidad}»: `
        : 'PREGÚNTALE UNA VEZ de qué universidad es y llama a "formato_de_la_universidad" con ella: ') +
      'si su formato está en la biblioteca se le pone solo; si no, dale el enlace para subir el suyo.'
    );
  }
  return (
    'Formato de la universidad: sin subir; el Word sale en el formato por defecto. PREGÚNTALE ' +
    'UNA VEZ si su universidad o facultad le dio un documento de formato o plantilla y, si lo ' +
    'tiene, dale el enlace para subirlo con "formato_de_la_universidad".'
  );
}

/** El formato puesto, como lo enseñan Claude y la página de subida. Null si no subió ninguno. */
async function formatoDelProyecto(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto?.plantillaAt) return null;
  return plantillaDelPanel(proyecto);
}

/** Si el informe es de empresa. Falso en tesis, artículo y los informes de curso. */
async function esInformeDeEmpresa(userId, productCode) {
  if (perfilDe(productCode).tipo !== 'informe') return false;
  const proyecto = await projectRepository.buscar(userId, productCode);
  return esDeEmpresa(proyecto?.fichaInforme);
}

/** Las normas y los idiomas que se pueden elegir, para el panel. */
function normasDisponibles() {
  return {
    normas: normas.NORMAS.map(({ id, nombre, familia }) => ({ id, nombre, familia })),
    idiomas: normas.IDIOMAS.map(({ id, nombre }) => ({ id, nombre })),
  };
}

/**
 * Cambia la norma desde el panel.
 *
 * Solo sobre un proyecto que ya existe. El proyecto nace desde el conector, que
 * es donde se comprueba la licencia; crearlo desde aquí sería la forma de tener
 * el proyecto de un método que no se compró.
 */
async function cambiarNorma({ userId, productCode, estiloCitas, idiomaCitas }) {
  const actual = await projectRepository.buscar(userId, productCode);

  // El panel enseña en blanco los métodos comprados sin nada guardado, y desde
  // ahí se puede elegir la norma. Se crea el proyecto, pero solo con licencia
  // vigente de ese método: sin esto cualquiera con cuenta podría crearse el de
  // uno que no compró.
  if (!actual) {
    const conLicencia = await projectRepository.productosConLicencia(userId);
    if (!conLicencia.includes(productCode)) return null;
  }

  const proyecto = await projectRepository.asegurar(userId, productCode, {
    estiloCitas,
    idiomaCitas: idiomaCitas ?? actual?.idiomaCitas ?? undefined,
  });

  return normaDelProyecto(proyecto);
}

/**
 * El enlace para descargar el Word desde la conversación.
 *
 * Nulo si no hay nada escrito: un enlace que lleva a «todavía no hay ningún
 * capítulo» hace creer que el servidor perdió el trabajo.
 */
async function enlaceDelWord(userId, productCode) {
  const proyecto = await projectRepository.buscar(userId, productCode);
  if (!proyecto) return null;

  /**
   * Y palabras DE LAS QUE SE IMPRIMEN.
   *
   * Contando todas, a quien solo había cerrado la Fase 1 se le daba un enlace
   * que al abrirlo decía «todavía no hay ningún capítulo escrito»: el Word no
   * lleva la propuesta de tema ni el cuestionario (ver `armarWord`). Mejor
   * decírselo en el chat que después del clic.
   */
  const nombradas = new Set((proyecto.esquema?.capitulos ?? []).flatMap((c) => c.de ?? []));
  const seImprime = (code) => !esquemaDeCapitulos.FASES_DE_TRABAJO.has(code) || nombradas.has(code);

  const palabras = (proyecto.stages ?? [])
    .filter((e) => seImprime(e.skillCode))
    .reduce((suma, e) => suma + (e.palabras ?? 0), 0);
  if (palabras === 0) return null;

  return { ...descarga.enlace({ userId, productCode }), norma: normaDelProyecto(proyecto) };
}

/** Un método comprado sin nada guardado: todo en blanco, sin fila detrás. */
function proyectoEnBlanco(productCode) {
  return {
    id: null,
    productCode,
    tema: null,
    carrera: null,
    universidad: null,
    pais: null,
    autor: null,
    esquema: null,
    asesor: null,
    retomarEn: null,
    estiloCitas: null,
    idiomaCitas: null,
    plantillaAt: null,
    plantillaNombre: null,
    reinicios: 0,
    updatedAt: null,
    stages: [],
  };
}

/**
 * Los proyectos del panel: los guardados y, detrás, los métodos con licencia
 * vigente que todavía no tienen nada.
 *
 * Antes solo salían los guardados, y quien compraba dos métodos y borraba el
 * progreso de uno dejaba de verlo, como si no lo tuviera. Un método comprado se
 * enseña siempre; si no hay nada, desde cero.
 *
 * Las dos consultas van una detrás de otra y no a la vez: la base admite cinco
 * conexiones y este panel lo abre cualquiera que entre en su perfil.
 */
async function deUsuario(userId, { esAdmin = false } = {}) {
  const guardados = await projectRepository.listarDeUsuario(userId);
  const conLicencia = await projectRepository.productosConLicencia(userId);
  // El administrador puede siempre; los demás, en los métodos donde se lo dieron.
  const conPermiso = esAdmin
    ? null
    : new Set(await projectRepository.productosConVariasTesis(userId));

  // Quien tiene varias tesis de un método ve una sola fila, la activa, con la
  // lista para cambiar de una a otra.
  const grupos = agruparPorMetodo(guardados);
  const listaDe = new Map(grupos.map((g) => [g.activa.productCode, g.tesis]));

  const yaEstan = new Set(listaDe.keys());
  const proyectos = [
    ...grupos.map((g) => g.activa),
    ...conLicencia.filter((codigo) => !yaEstan.has(codigo)).map(proyectoEnBlanco),
  ];

  const nombres = await projectRepository.nombresDeProducto(proyectos.map((p) => p.productCode));

  return Promise.all(
    proyectos.map(async (proyecto) => {
      const catalogo = await skillService.listCatalog(proyecto.productCode);
      const porCapitulo = new Map(proyecto.stages.map((e) => [e.skillCode, e]));

      /**
       * Qué fases van dentro del Word y cuáles no.
       *
       * Sin esto, el panel decía «1 · Tema y delimitación — En curso · 413
       * palabras» mientras el conector contestaba que no hay ningún capítulo
       * guardado. Las dos cosas eran ciertas —esas palabras son de una fase de
       * trabajo, no de un capítulo—, pero leídas juntas parecen un fallo del
       * servidor. Se dice cuál es cuál y se acabó la contradicción aparente.
       */
      const nombradas = new Set(
        (proyecto.esquema?.capitulos ?? []).flatMap((c) => c.de ?? []),
      );
      // Y los aspectos administrativos, que solo salen mientras es el proyecto.
      const informeFinal = esquemaDeCapitulos.yaEsInformeFinal(
        new Set(proyecto.stages.filter((e) => (e.palabras ?? 0) > 0).map((e) => e.skillCode)),
      );

      const etapas = catalogo.map((skill) => {
        const etapa = porCapitulo.get(skill.code);
        return {
          code: skill.code,
          displayName: skill.displayName,
          apoyo: esApoyo(skill.displayName),
          /**
           * Falso = se trabaja aquí, pero su texto no sale en el documento: la
           * propuesta de tema, el cuestionario y la bitácora de campo. Salvo
           * que el esquema de su facultad las pida como capítulo.
           */
          enDocumento:
            nombradas.has(skill.code) ||
            (!esquemaDeCapitulos.FASES_DE_TRABAJO.has(skill.code) &&
              !(informeFinal && esquemaDeCapitulos.SOLO_DEL_PROYECTO.has(skill.code))),
          estado: etapa?.estado ?? 'PENDIENTE',
          resumen: etapa?.resumen ?? null,
          palabras: etapa?.palabras ?? 0,
          updatedAt: etapa?.updatedAt ?? null,
        };
      });

      // El avance es de las fases. Las herramientas de apoyo van aparte.
      const fases = etapas.filter((e) => !e.apoyo);
      const listos = fases.filter((e) => e.estado === 'LISTO').length;

      return {
        id: proyecto.id,
        /** Falso = método comprado sin nada guardado todavía: no hay nada que borrar. */
        guardado: proyecto.id !== null,
        productCode: proyecto.productCode,
        /** El nombre de venta. Si ningún plan lo nombra, el código: feo pero cierto. */
        productName: nombres.get(proyecto.productCode) ?? proyecto.productCode,
        /** Nombre de la tesis activa; solo lo tienen las que se abrieron aparte. */
        nombre: proyecto.nombre ?? null,
        /** Todas sus tesis de este método, por orden de creación. Vacía si no hay nada guardado. */
        tesis: listaDe.get(proyecto.productCode) ?? [],
        /** Si puede abrir otra tesis: administradores, o licencia con el permiso encendido. */
        puedeCrearTesis: esAdmin || conPermiso.has(proyecto.productCode),
        tema: proyecto.tema,
        carrera: proyecto.carrera,
        universidad: proyecto.universidad,
        /** Quién firma la portada. Nulo = el nombre de la cuenta. */
        autor: proyecto.autor ?? null,
        /**
         * Los capítulos del documento, si su facultad los numera de otra forma.
         * Nulo = la estructura del método. Ver `project.esquema`.
         */
        esquema: esquemaDeCapitulos.tieneEsquema(proyecto.esquema) ? proyecto.esquema.capitulos : null,
        asesor: proyecto.asesor ?? null,
        /** Tesis, artículo o informe: el panel cambia sus textos con esto. */
        tipo: perfilDe(proyecto.productCode).tipo,
        /** Solo del informe: curso, docente, integrantes, entrega. Null en los demás. */
        fichaInforme: proyecto.fichaInforme ?? null,
        norma: normaDelProyecto(proyecto),
        plantilla: proyecto.plantillaAt ? await plantillaDelPanel(proyecto) : null,
        /** El Word que subió para que Claude lo cite, o null. */
        documento: await documentoService.fichaDelPanel(proyecto),
        /** El avance que subió desde el panel y a qué fases fue, o null. */
        avanceSubido: await avanceService.fichaDelPanel(proyecto),
        updatedAt: proyecto.updatedAt,
        etapas,
        avance: { listos, total: fases.length },
        // Por dónde retomar: la que eligió, la en curso o la primera sin cerrar
        // (ver `faseParaRetomar`). Nulo cuando ya no queda ninguna, que es lo
        // que distingue «terminó» de «no ha empezado».
        siguiente: faseParaRetomar(fases, proyecto.retomarEn, (e) => e.estado),
        /** Si `siguiente` la eligió él y no la regla: el panel ofrece volver a la automática. */
        retomarElegido: retomarVigente(fases, proyecto.retomarEn),
        /** Cuántas veces más puede empezar de cero; null = sin tope (administrador). */
        reiniciosRestantes: esAdmin ? null : Math.max(0, MAX_REINICIOS - (proyecto.reinicios ?? 0)),
      };
    }),
  );
}

/** Caracteres por parte al leer un capítulo guardado: holgado para una respuesta del conector. */
const POR_PARTE = 24000;

/**
 * Parte un texto largo en trozos de como mucho `maximo` caracteres.
 *
 * Por párrafos, para que ninguna parte empiece a mitad de frase ni parta una
 * tabla. Solo un párrafo que por sí solo pase del máximo se corta a la fuerza.
 */
function enPartes(texto, maximo = POR_PARTE) {
  const partes = [];
  let actual = '';

  for (const bloque of texto.split(/\n{2,}/)) {
    const junto = actual === '' ? bloque : `${actual}\n\n${bloque}`;
    if (junto.length > maximo && actual !== '') {
      partes.push(actual);
      actual = bloque;
    } else {
      actual = junto;
    }
  }
  if (actual !== '') partes.push(actual);

  return partes.flatMap((parte) => {
    if (parte.length <= maximo) return [parte];
    const trozos = [];
    for (let i = 0; i < parte.length; i += maximo) trozos.push(parte.slice(i, i + maximo));
    return trozos;
  });
}

/**
 * El texto guardado de un capítulo, por partes.
 *
 * POR QUÉ HACE FALTA
 * ------------------
 * La Discusión se escribe contra los Resultados y las Conclusiones contra todo
 * lo anterior, pero `ver_capitulo` solo devolvía lo acordado, y ninguna
 * herramienta el texto. Las skills acababan pidiéndole al tesista que pegara
 * en la conversación lo que ya estaba guardado aquí.
 *
 * Null si el capítulo no es de esta licencia. `vacio` si todavía no tiene texto.
 */
/**
 * La sección aparte de este producto con esa clave, con forma de capítulo, o null.
 *
 * El resumen y la introducción de un informe no son skills del catálogo, pero se
 * guardan y se leen como un capítulo más. En tesis y artículo siempre es null.
 */
function seccionAparte(productCode, clave) {
  const seccion = perfilDe(productCode).seccionesAparte.find((s) => s.clave === clave);
  return seccion ? { code: seccion.clave, displayName: seccion.titulo, productCodes: [] } : null;
}

async function textoDeCapitulo(userId, productCode, skillCode, { parte = 1, seccion = null } = {}) {
  const aparte = seccionAparte(productCode, skillCode);
  const [proyecto, delCatalogo] = await Promise.all([
    projectRepository.buscar(userId, productCode),
    aparte ?? skillService.findByCode(skillCode),
  ]);

  // Un capítulo propio del reglamento de su facultad no está en el catálogo: se
  // resuelve contra el esquema del proyecto, que ya está leído aquí.
  const propio = aparte ?? esquemaDeCapitulos.capituloPropio(proyecto?.esquema, skillCode);
  const skill = propio ?? delCatalogo;

  if (!skill || (!propio && !skillService.perteneceAlGrupo(skill, productCode))) return null;

  const texto = proyecto ? await almacen.leer(proyecto.id, skillCode) : null;
  if (!texto || texto.trim() === '') return { skill, vacio: true };

  // Una sola sección («Sesión 11»), con la lista de las que hay para poder
  // pedir otra. Ver `project.secciones`.
  if (seccion) {
    return {
      skill,
      vacio: false,
      seccion: secciones.leer(texto, seccion),
      titulos: secciones.titulos(texto),
      palabras: almacen.palabrasDe(texto),
    };
  }

  const partes = enPartes(texto);
  const numero = Math.min(Math.max(1, Number(parte) || 1), partes.length);

  return {
    skill,
    vacio: false,
    parte: numero,
    partes: partes.length,
    palabras: almacen.palabrasDe(texto),
    texto: partes[numero - 1],
  };
}

module.exports = {
  capituloDeMapeo,
  seccionAparte,
  seccionDelDocumento,
  guardarEsquema,
  quitarEsquema,
  formatoDelProyecto,
  esInformeDeEmpresa,
  lineaDeFormato,
  textoDeCapitulo,
  enPartes,
  contexto,
  resumen,
  detalleDeCapitulo,
  loQueFalta,
  guardarAvance,
  guardarCapitulo,
  armarWord,
  armarBibtex,
  revisarEvidencia,
  verificarCitas,
  controlAlGuardar,
  guardarAnalisis,
  normaDelProyecto,
  normasDisponibles,
  cambiarNorma,
  enlaceDelWord,
  recibirAnalisis,
  leerAnalisis,
  consultarAnalisis,
  guardarPlantilla,
  formatoDesdeSuWord,
  mensajeDeFormatoDeSuWord,
  esFormatoDeSuWord,
  quitarPlantilla,
  ajustarFormato,
  reiniciarProyecto,
  crearTesis,
  activarTesis,
  tesisDelMetodo,
  eliminarTesis,
  cambiarAutor,
  cambiarAsesor,
  cambiarRetomar,
  marcarFase,
  quitarPortadaDePlantilla,
  auditar,
  siguientePaso,
  faseParaRetomar,
  deUsuario,
  esApoyo,
  anioDelPeriodo,
  CAPITULOS_DE_RESULTADOS,
};
