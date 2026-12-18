'use strict';
const { fromJsonSchema } = require('@modelcontextprotocol/server');
const normas = require('../projects/project.normas');
const etapas = require('../projects/project.etapas');
const bloquesDeAnalisis = require('../projects/project.bloques');
const ESQUEMA_FUENTES = fromJsonSchema({
  type: 'object',
  properties: {
    tema: {
      type: 'string',
      minLength: 3,
      description:
        'Sobre qué buscar, EN INGLÉS y en palabras del contenido, no una pregunta entera: ' +
        '«construct validity», «convenience sampling», «Cronbach alpha». ' +
        'Tradúcelo tú: el tesista escribe en español y la biblioteca de Acosta está en inglés.',
    },
    temaOriginal: {
      type: 'string',
      description:
        'El mismo tema EN ESPAÑOL, tal como lo dijo el tesista. Mándalo siempre. ' +
        'Con estas palabras se busca también en SU biblioteca —su Zotero, sus exports—, que ' +
        'suele estar en español y no la encuentra el tema en inglés. ' +
        'Y si no hay nada en ninguna, esta herramienta sale sola al catálogo abierto ' +
        'usando estas palabras, y ahí el español encuentra lo que el inglés no: Scielo, ' +
        'Redalyc y los repositorios latinoamericanos.',
    },
    pais: {
      type: 'string',
      description:
        'Código de dos letras del país del tesista: «pe» Perú, «es» España, «co» Colombia, «mx» México. ' +
        'Solo se usa si hay que salir al catálogo abierto, y sirve para traerle ' +
        'ANTECEDENTES NACIONALES, que es lo que le va a pedir su jurado.',
    },
    cuantas: {
      type: 'integer',
      minimum: 1,
      maximum: 15,
      description: 'Cuántas fuentes quieres. Por omisión, seis.',
    },
  },
  required: ['tema'],
  additionalProperties: false,
});

/**
 * La bola de nieve no pide tema: parte de lo que el tesista ya tiene.
 *
 * Es la diferencia con las otras dos búsquedas y conviene que se note en el
 * esquema: aquí no hay nada que teclear mal.
 */
/**
 * Añadir fuentes por DOI desde la conversación.
 *
 * El DOI y nada más: el título, los autores y el año se traen del catálogo. Si
 * se dejara al asistente mandar la ficha entera, la mitad de las fuentes de una
 * tesis acabarían con el año que le pareció y con un DOI que no resuelve, que
 * es exactamente lo que este producto existe para evitar.
 */
const DOIS_A_ANADIR = {
  type: 'array',
  minItems: 1,
  maxItems: 60,
  items: { type: 'string', minLength: 7 },
  description:
    'Los DOI de las fuentes que el tesista quiere guardar, tal como aparecen en la lista ' +
    'que le enseñaste. NO los inventes ni los completes de memoria: si no tienes el DOI ' +
    'exacto, no la añadas.',
};

/**
 * Libros por ISBN: casi nunca tienen DOI (Hernández-Sampieri, Ñaupas, Bernal).
 * La ficha la trae el servidor, igual que con los DOI.
 */
const ISBNS_A_ANADIR = {
  type: 'array',
  minItems: 1,
  maxItems: 60,
  items: { type: 'string', minLength: 10, maxLength: 25 },
  description:
    'Los ISBN de LIBROS que el tesista quiere guardar (con o sin guiones): los de la lista de ' +
    'tu skill, los que te dé él o los que veas en una ficha. NO los inventes de memoria.',
};

const ESQUEMA_ANADIR = fromJsonSchema({
  type: 'object',
  properties: {
    dois: DOIS_A_ANADIR,
    isbns: ISBNS_A_ANADIR,
  },
  additionalProperties: false,
});

/**
 * Lo mismo, más las fuentes sin DOI: sin esto quedaban como [FALTA FUENTE] y se
 * mandaba al tesista a añadirlas en la web (E2E de la revisión, 6-nov-2026).
 * Desde el 8-dic-2026 vale en todos los productos y también para el material
 * que el tesista tiene en la mano (un PDF que adjuntó en el chat, el manual de
 * su curso): nadie tiene que escribir la ficha en la web.
 */
const ESQUEMA_ANADIR_REVISION = fromJsonSchema({
  type: 'object',
  properties: {
    dois: DOIS_A_ANADIR,
    isbns: ISBNS_A_ANADIR,
    repositorio: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string', minLength: 5, maxLength: 200 },
      description:
        'Los identificadores («id: …») de las tesis y artículos que salieron en ' +
        '"buscar_tesis_peruanas" y que el tesista quiere guardar. La ficha la trae el ' +
        'repositorio: no copies sus datos a "sinDoi".',
    },
    sinDoi: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      description:
        'Fuentes SIN DOI: un informe de un ministerio, un boletín, una tesis de repositorio, una ' +
        'norma, o un material que el tesista ADJUNTÓ EN EL CHAT (su PDF, el manual o el PPT de su ' +
        'curso). Los datos se copian de la propia página o del propio archivo: título, autores o ' +
        'institución, año y, si está en línea, la dirección. Nunca una recordada.',
      items: {
        type: 'object',
        properties: {
          titulo: { type: 'string', minLength: 5, maxLength: 500 },
          autores: {
            type: 'string',
            maxLength: 500,
            description: 'Para citar: «Apellido, I.; Apellido, I.», o la institución autora.',
          },
          anio: { type: 'integer', minimum: 1500, maximum: 2100 },
          fuente: {
            type: 'string',
            maxLength: 300,
            description: 'Dónde se publicó: la institución, la serie o el repositorio.',
          },
          tipo: { type: 'string', enum: ['articulo', 'tesis', 'libro', 'informe', 'otro'] },
          grado: {
            type: 'string',
            enum: ['pregrado', 'maestria', 'doctorado'],
            description: 'Solo en las tesis, si consta.',
          },
          url: {
            type: 'string',
            minLength: 8,
            maxLength: 500,
            description:
              'La dirección que abriste. Si es un archivo que adjuntó en el chat y no está en ' +
              'línea, no la pongas: entonces "autores" es obligatorio.',
          },
        },
        required: ['titulo'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
});

/**
 * Ver su biblioteca sin tema.
 *
 * Es lo que pide quien dice «entra a mi Zotero» o «qué fuentes tengo», y no hay
 * palabra que buscar en esa frase.
 */
const ESQUEMA_MIS_FUENTES = fromJsonSchema({
  type: 'object',
  properties: {
    pagina: {
      type: 'integer',
      minimum: 1,
      description: 'Qué página de la lista. Por omisión, la primera; la respuesta dice cuántas hay.',
    },
    origen: {
      type: 'string',
      enum: ['todas', 'zotero', 'mendeley', 'subidas'],
      description:
        '«zotero» para ver solo lo que trajo de su Zotero; «mendeley», lo de su Mendeley; ' +
        '«subidas», lo que subió de un export o guardó por DOI. Por omisión, todas.',
    },
    detalle: {
      type: 'boolean',
      description:
        'true para la ficha ENTERA de cada fuente (revista, DOI, resumen y notas), de 10 en 10. ' +
        'Úsalo para llenar la MATRIZ de artículos que le dio su asesor. Por omisión, solo autor, año y título.',
    },
    actualizar: {
      type: 'boolean',
      description:
        'true para traer AHORA lo nuevo de su Zotero y su Mendeley antes de listar. Pásalo cuando ' +
        'diga que acaba de añadir algo allí, o cuando no encuentres una fuente que dice tener. ' +
        'Tarda unos segundos; no lo pases en cada llamada.',
    },
  },
  additionalProperties: false,
});

const ESQUEMA_BOLA = fromJsonSchema({
  type: 'object',
  properties: {
    desdeAnio: {
      type: 'integer',
      minimum: 1900,
      description:
        'Solo para lo que viene DESPUÉS: acota desde qué año quieres los trabajos que citan ' +
        'a los suyos. Útil cuando su marco teórico se ha quedado viejo y busca lo último.',
    },
    cuantas: {
      type: 'integer',
      minimum: 1,
      maximum: 15,
      description: 'Cuántas devolver de cada lado. Por defecto 8.',
    },
  },
  additionalProperties: false,
});

/**
 * Tesis peruanas de ALICIA (RENATI), lo mismo que la pestaña de la web. Ni
 * OpenAlex ni Scopus tienen las de pregrado y maestría (E2E en claude.ai,
 * 8-dic-2026: tres búsquedas en OpenAlex y ninguna tesis peruana).
 */
const ESQUEMA_TESIS_PERUANAS = fromJsonSchema({
  type: 'object',
  properties: {
    tema: {
      type: 'string',
      minLength: 3,
      maxLength: 300,
      description:
        'Palabras clave EN ESPAÑOL, como se titulan las tesis peruanas: «satisfacción laboral ' +
        'docentes», «clima organizacional Trujillo». Pocas palabras: se buscan todas a la vez.',
    },
    tipos: {
      type: 'array',
      items: { type: 'string', enum: ['pregrado', 'maestria', 'doctorado', 'articulos'] },
      description: 'Acota el tipo. Sin él entran todos.',
    },
    desdeAnio: { type: 'integer', minimum: 1950, maximum: 2100, description: 'Solo desde ese año.' },
  },
  required: ['tema'],
  additionalProperties: false,
});

const ESQUEMA_LITERATURA = fromJsonSchema({
  type: 'object',
  properties: {
    tema: {
      type: 'string',
      minLength: 3,
      description:
        'Sobre qué buscar. AQUÍ SÍ VALE EL ESPAÑOL: esta base indexa Scielo, Redalyc y ' +
        'repositorios latinoamericanos. Escribe el tema como lo diría el tesista.',
    },
    idioma: {
      type: 'string',
      enum: ['es', 'en', 'pt'],
      description:
        'Acota el idioma de los trabajos. Úsalo con «es» cuando el tesista quiera fuentes ' +
        'que pueda leer sin traducir. Si lo omites, entran todos los idiomas.',
    },
    pais: {
      type: 'string',
      description:
        'Código de dos letras del país de los autores: «pe» Perú, «es» España, «co» Colombia, «mx» ' +
        'México, «cl» Chile. ES LO QUE PIDE UN JURADO cuando pregunta qué se ha estudiado ' +
        'sobre esto en el país. Sin él, entra la producción de todo el mundo.',
    },
    desdeAnio: {
      type: 'integer',
      minimum: 1900,
      description: 'Solo trabajos publicados desde ese año. Útil para «los últimos cinco años».',
    },
    cuantas: {
      type: 'integer',
      minimum: 1,
      maximum: 15,
      description: 'Cuántas fuentes quieres. Por omisión, seis.',
    },
    base: {
      type: 'string',
      enum: ['openalex', 'pubmed', 'europepmc', 'semanticscholar', 'core'],
      description:
        'Dónde buscar. Por omisión «openalex» (todas las áreas, con lo latinoamericano). ' +
        '«pubmed»: salud y medicina (enfermería, nutrición, psicología clínica, odontología). ' +
        '«europepmc»: biomedicina y ciencias de la vida, también preprints. ' +
        '«semanticscholar»: todas las áreas, con resumen y PDF abierto. ' +
        '«core»: repositorios de universidades, tesis y artículos con PDF. ' +
        'Con pubmed, europepmc, semanticscholar y core escribe el tema EN INGLÉS, y no ' +
        'filtran por país ni por idioma.',
    },
  },
  required: ['tema'],
  additionalProperties: false,
});

/**
 * Buscar en Scopus desde la conversación.
 *
 * Los mismos límites que la ruta de la web (`scopus.schema`): la ecuación no se
 * valida —quien sabe si vale es Scopus— y solo se acota su tamaño.
 */
const ESQUEMA_SCOPUS = fromJsonSchema({
  type: 'object',
  properties: {
    ecuacion: {
      type: 'string',
      minLength: 3,
      maxLength: 1000,
      description:
        'La ecuación de búsqueda de Scopus, EN INGLÉS, que es el idioma en que está indexado. ' +
        'Por ejemplo: TITLE-ABS-KEY("generative AI" AND "critical thinking" AND "university ' +
        'students"). Si el tesista te da su tema en español, tradúcelo tú y arma la ecuación ' +
        'con TITLE-ABS-KEY, comillas para las frases y AND entre las ideas. Si te pega una ' +
        'ecuación ya hecha, pásala tal cual.',
    },
    orden: {
      type: 'string',
      enum: ['citas', 'recientes', 'relevancia'],
      description: 'Cómo ordenar. Por omisión, lo más citado primero.',
    },
    pagina: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: 'Qué página de resultados, de 25 en 25. Por omisión, la primera.',
    },
  },
  required: ['ecuacion'],
  additionalProperties: false,
});

/** Guardar lo que eligió de Scopus. Viaja el EID y solo el EID, como en la web. */
const ESQUEMA_GUARDAR_SCOPUS = fromJsonSchema({
  type: 'object',
  properties: {
    eids: {
      type: 'array',
      minItems: 1,
      maxItems: 25,
      items: { type: 'string', minLength: 5, maxLength: 64 },
      description:
        'Los EID de Scopus de las fuentes que el tesista quiere guardar («2-s2.0-…»), tal como ' +
        'salieron en "buscar_en_scopus". NO los inventes ni los completes de memoria.',
    },
  },
  required: ['eids'],
  additionalProperties: false,
});

/**
 * Armar el corpus de una revisión desde la conversación (`corpus.revision`).
 * Las bases que se aceptan son las de `externas` más Scopus, OpenAlex y SciELO.
 */
const ESQUEMA_CORPUS = fromJsonSchema({
  type: 'object',
  properties: {
    clave: {
      type: 'string',
      minLength: 2,
      maxLength: 30,
      description: 'La palabra del tema de la ruta (p. ej. «tecnoestres»): da nombre a los archivos.',
    },
    bases: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'string',
        enum: [
          'scopus', 'openalex', 'scielo', 'pubmed', 'europepmc', 'eric', 'doaj', 'latinoamerica',
          'crossref', 'openaire', 'hal', 'zenodo', 'arxiv', 'core', 'semanticscholar',
        ],
      },
      description:
        'Dónde buscar. Lo corriente en una revisión: ["scopus", "openalex", "scielo"]. Salud: ' +
        'añade "pubmed". Educación: "eric". «latinoamerica» son tesis de LA Referencia.',
    },
    ecuacionScopus: {
      type: 'string',
      minLength: 3,
      maxLength: 2000,
      description:
        'La ecuación de Scopus, en inglés y con su sintaxis, CON los filtros dentro: ' +
        'TITLE-ABS-KEY(...) AND PUBYEAR > 2018 AND PUBYEAR < 2026 AND (DOCTYPE(ar) OR DOCTYPE(re)). ' +
        'Va literal al registro del PRISMA. Obligatoria si "bases" lleva scopus.',
    },
    consulta: {
      type: 'string',
      minLength: 3,
      maxLength: 1000,
      description:
        'La consulta para las demás bases, booleana y en inglés (añade sinónimos en español si ' +
        'busca en SciELO): ("technostress" OR "techno-stress") AND (teacher* OR faculty). Se busca ' +
        'en título y resumen. Los años, el tipo y el idioma van en sus campos, no aquí.',
    },
    desdeAnio: { type: 'integer', minimum: 1900, maximum: 2100, description: 'Año inicial (no Scopus).' },
    hastaAnio: { type: 'integer', minimum: 1900, maximum: 2100, description: 'Año final (no Scopus).' },
    soloArticulos: {
      type: 'boolean',
      description: 'Solo artículos y revisiones en OpenAlex y SciELO. Por omisión, sí.',
    },
    idiomas: {
      type: 'array',
      maxItems: 6,
      items: { type: 'string', pattern: '^[a-z]{2}$' },
      description: 'Códigos ISO de idioma para OpenAlex y SciELO: ["en", "es", "pt"]. Por omisión, todos.',
    },
    maximoPorBase: {
      type: 'integer',
      minimum: 25,
      maximum: 2000,
      description:
        'Cuántos registros bajar por base, los más citados primero. Por omisión 500. Si una base ' +
        'tiene más que esto, la búsqueda no está completa para un PRISMA: afina antes la ecuación.',
    },
  },
  required: ['clave', 'bases'],
  additionalProperties: false,
});

/** Consultar una revista en Scopus, por nombre o ISSN (`scopus.revistas`). */
const ESQUEMA_REVISTA = fromJsonSchema({
  type: 'object',
  properties: {
    revista: {
      type: 'string',
      minLength: 3,
      maxLength: 200,
      description: 'El nombre de la revista tal como se publica («Comunicar») o su ISSN («1134-3478»).',
    },
  },
  required: ['revista'],
  additionalProperties: false,
});

const GUARDAR_AVANCE = {
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo sobre el que quedó algo decidido, tal como aparece en ' +
        'listar_capitulos. Omítelo si solo estás guardando el tema o la universidad.',
    },
    estado: {
      type: 'string',
      enum: ['PENDIENTE', 'EN_CURSO', 'LISTO'],
      description:
        'Cómo queda ese capítulo. Marca LISTO SOLO si el tesista ha dicho que lo da por ' +
        'bueno. No lo decidas tú porque hayáis escrito mucho: un capítulo que se da por ' +
        'cerrado sin que él lo cierre es el que luego no se sostiene ante el jurado.',
    },
    resumen: {
      type: 'string',
      maxLength: 1500,
      description:
        'Qué quedó decidido, en dos o tres frases y en concreto: los objetivos que se ' +
        'fijaron, la población que se eligió, el diseño acordado. NO el texto del ' +
        'capítulo — esto es la memoria de lo acordado, no el documento. Lo leerá el ' +
        'asistente que atienda al tesista la próxima vez, que no habrá visto esta ' +
        'conversación.',
    },
    tema: {
      type: 'string',
      description: 'El tema de la tesis ya delimitado, si se ha fijado o ha cambiado.',
    },
    carrera: { type: 'string', description: 'La carrera del tesista.' },
    universidad: { type: 'string', description: 'Su universidad.' },
    pais: {
      type: 'string',
      description:
        'El país donde estudia, en dos letras: «es» España, «mx» México, «co» Colombia. Si es del ' +
        'Perú no hace falta. GUÁRDALO en cuanto sepas que estudia fuera del Perú —por lo que diga o ' +
        'por su universidad—: con «es», "mi_proyecto" te dirá cómo adaptar el método a un TFG o un TFM.',
    },
    autor: {
      type: 'string',
      description:
        'Quién firma la tesis, tal como debe salir en la portada del Word y con sus dos ' +
        'apellidos («Ana María Quispe Flores»). Sin esto la portada sale con el nombre de la ' +
        'CUENTA, que no siempre es el del tesista: guárdalo en cuanto sepas que es otro.',
    },
    asesor: {
      type: 'string',
      description:
        'El nombre de su asesor o asesora, tal como debe salir en la portada del Word, con su ' +
        'grado si lo dice («Dr. Juan Pérez Gómez»). Si todavía no tiene, manda "" (vacío): así ' +
        'queda anotado que ya se preguntó y no se le vuelve a preguntar.',
    },
    estiloCitas: {
      type: 'string',
      enum: normas.IDS_DE_NORMA,
      description:
        'La norma de citas que exige su universidad o su asesor. El Word sale con las citas ' +
        'y las referencias ya escritas en ella, con notas al pie si la norma las pide. ' +
        'PREGÚNTASELA antes de que descargue su Word si el proyecto no la tiene elegida, y ' +
        'no la supongas por la universidad. Las que hay: ' +
        normas.NORMAS.map((n) => `${n.id} (${n.nombre})`).join('; ') +
        '.',
    },
    idiomaCitas: {
      type: 'string',
      enum: normas.IDS_DE_IDIOMA,
      description:
        'Idioma de las citas: decide «y» o «and», «s. f.» o «n.d.». Si no se dice, español ' +
        '(es-ES). Solo cámbialo si escribe la tesis en inglés o si se lo piden.',
    },
    datos: {
      type: 'object',
      description:
        'Lo mismo que el resumen pero por campos, para los capítulos que los tienen. ' +
        'Mándalo SIEMPRE que se fije uno de estos, además del resumen: el resumen se lee, ' +
        'los campos se usan.\n\n' +
        'tema-y-delimitacion: tema, poblacion, ambito, periodo.\n' +
        'problema-y-objetivos: problemaGeneral, objetivoGeneral, objetivosEspecificos ' +
        '(lista), hipotesis (lista), variables (lista).\n' +
        'metodologia: enfoque, diseno, nivel, muestra, muestreo, tecnica, instrumento, ' +
        'analisis (lista).\n' +
        'instrumento-investigacion: nombre, dimensiones (lista), items, escala, validez, ' +
        'confiabilidad.\n' +
        'analisis-datos-rstudio: pruebas (lista), software, hallazgos (lista).\n\n' +
        'Los capítulos que no salen aquí no llevan campos: para esos basta el resumen. ' +
        'Manda solo lo que se haya fijado; lo que no mandes se queda como estaba.',
      additionalProperties: true,
    },
  },
  additionalProperties: false,
};

const ESQUEMA_GUARDAR_AVANCE = fromJsonSchema(GUARDAR_AVANCE);

/**
 * El mismo esquema para el Trabajo de Suficiencia Profesional.
 *
 * Solo cambia la lista de campos por capítulo: a quien hace un TSP no se le
 * enseñan hipótesis, muestra ni instrumento, porque Claude acaba rellenando lo
 * que ve. Los campos son los de `project.etapas`.
 */
const ESQUEMA_GUARDAR_AVANCE_TSP = fromJsonSchema({
  ...GUARDAR_AVANCE,
  properties: {
    ...GUARDAR_AVANCE.properties,
    tema: {
      type: 'string',
      description: 'El título del trabajo de suficiencia profesional, si se ha fijado o ha cambiado.',
    },
    datos: {
      ...GUARDAR_AVANCE.properties.datos,
      description:
        'Lo mismo que el resumen pero por campos, para los capítulos que los tienen. ' +
        'Mándalo SIEMPRE que se fije uno de estos, además del resumen: el resumen se lee, ' +
        'los campos se usan.\n\n' +
        'tsp-fase0-experiencia: empresa, rubro, cargo, periodo, experiencia, problema, ' +
        'evidencias (lista).\n' +
        'tsp-fase1-introduccion: problemaGeneral, objetivoGeneral, objetivosEspecificos (lista).\n' +
        'tsp-fase3-experiencia: metodologia, actividades (lista), herramientas (lista).\n' +
        'tsp-fase4-resultados: indicadores (lista), logros (lista).\n\n' +
        'Los capítulos que no salen aquí no llevan campos: para esos basta el resumen. ' +
        'Manda solo lo que se haya fijado; lo que no mandes se queda como estaba.',
    },
  },
});

/**
 * El mismo esquema para el libro académico o la guía (23-nov-2026).
 *
 * Como el del TSP: solo cambia la lista de campos. Al autor de un libro no se
 * le enseñan objetivos, población ni hipótesis. Los campos son los de
 * `project.etapas`.
 */
const ESQUEMA_GUARDAR_AVANCE_LIBRO = fromJsonSchema({
  ...GUARDAR_AVANCE,
  properties: {
    ...GUARDAR_AVANCE.properties,
    tema: {
      type: 'string',
      description: 'El título del libro, con su subtítulo si lo tiene, si se ha fijado o ha cambiado.',
    },
    datos: {
      ...GUARDAR_AVANCE.properties.datos,
      description:
        'Lo mismo que el resumen pero por campos, para los capítulos que los tienen. ' +
        'Mándalo SIEMPRE que se fije uno de estos, además del resumen: el resumen se lee, ' +
        'los campos se usan.\n\n' +
        'libro-fase0-plan: tipoLibro, lector, proposito, extension, experiencia, ' +
        'capitulos (lista, hasta 24).\n\n' +
        'Las demás fases no llevan campos: para esas basta el resumen. ' +
        'Manda solo lo que se haya fijado; lo que no mandes se queda como estaba.',
    },
  },
});

/**
 * El mismo esquema con la ficha del informe estudiantil.
 *
 * Aparte y no dentro del de siempre: tesis y artículo no tienen curso ni
 * docente, y una propiedad que Claude ve la acaba rellenando. Solo se registra
 * para el perfil de informe (ver `productos/producto.perfil`).
 */
const ESQUEMA_GUARDAR_AVANCE_INFORME = fromJsonSchema({
  ...GUARDAR_AVANCE,
  properties: {
    ...GUARDAR_AVANCE.properties,
    informe: {
      type: 'object',
      description:
        'La ficha del informe: sale en la portada del Word y marca el calendario hasta la ' +
        'entrega. Un informe de curso usa tipo, curso, docente, integrantes, cicloSeccion, ciudad, ' +
        'fechaEntrega y rubrica; uno de empresa, ambito "empresa" y los campos marcados «Empresa». ' +
        'No mezcles los de un ámbito con los del otro. ' +
        'Mándala EN CUANTO te diga uno de estos datos, sin esperar a ' +
        'tenerlos todos. Lo que no mandes se queda como estaba; los integrantes se mandan ' +
        'TODOS cada vez, porque la lista sustituye a la anterior.',
      properties: {
        ambito: {
          type: 'string',
          enum: ['curso', 'empresa'],
          description:
            'Mándalo SOLO en un informe de empresa, con "empresa". En uno de curso no lo mandes: ' +
            'una ficha sin ámbito es de curso.',
        },
        tipo: {
          type: 'string',
          enum: [
            'curso', 'proyecto', 'caso', 'monografia',
            'diagnostico', 'gestion', 'factibilidad', 'mercado', 'tecnico', 'auditoria', 'avance',
            'incidente', 'sostenibilidad', 'duediligence', 'desempeno', 'clima', 'otro',
          ],
          description:
            'De curso: curso = informe académico sobre un tema del curso; proyecto = informe de un ' +
            'proyecto que hizo; caso = análisis de un caso que le dieron; monografia = monografía o ' +
            'trabajo monográfico, un tema desarrollado a fondo con fuentes. De empresa: diagnostico, ' +
            'gestion (resultados de un periodo), factibilidad (o plan de negocio), mercado, ' +
            'tecnico, auditoria (interna), avance (de un proyecto), incidente, sostenibilidad, ' +
            'duediligence, desempeno, clima u otro.',
        },
        curso: { type: 'string', description: 'El nombre del curso, como sale en su sílabo.' },
        docente: {
          type: 'string',
          description:
            'El docente, como debe salir en la portada, con su grado si lo dice. "" (vacío) si ' +
            'no hay docente que poner: así no se le vuelve a preguntar.',
        },
        integrantes: {
          type: 'array',
          maxItems: 10,
          description: 'Quienes firman el informe, en el orden de la portada.',
          items: {
            type: 'object',
            properties: {
              nombre: { type: 'string', description: 'Nombres y apellidos.' },
              codigo: { type: 'string', description: 'Su código de estudiante, si la portada lo pide.' },
            },
            required: ['nombre'],
            additionalProperties: false,
          },
        },
        cicloSeccion: { type: 'string', description: 'Ciclo y sección: «IV ciclo, sección B».' },
        ciudad: { type: 'string', description: 'La ciudad que va en la portada.' },
        fechaEntrega: {
          type: 'string',
          description: 'La fecha de entrega que puso el docente, como AAAA-MM-DD.',
        },
        rubrica: {
          type: 'string',
          maxLength: 1500,
          description:
            'Los criterios de la rúbrica o de la consigna, resumidos. Con esto se revisa el ' +
            'informe antes de entregarlo: NO los inventes si no te los ha dado.',
        },
        // ── Solo en un informe de empresa ──
        empresa: { type: 'string', description: 'Empresa: la empresa que se analiza, con su nombre comercial.' },
        sector: { type: 'string', description: 'Empresa: el sector y el tamaño, en texto.' },
        destinatario: {
          type: 'string',
          description: 'Empresa: a quién va el informe («Gerencia General», «el directorio», «Banco X»).',
        },
        preparadoPor: {
          type: 'string',
          description: 'Empresa: quien lo firma: la consultora, el área o la persona.',
        },
        cargo: { type: 'string', description: 'Empresa: el cargo de quien lo firma.' },
        periodo: { type: 'string', description: 'Empresa: lo que cubre el informe («enero a marzo de 2026»).' },
        confidencial: {
          type: 'boolean',
          description: 'Empresa: verdadero si la portada lleva la marca de documento confidencial.',
        },
        decision: {
          type: 'string',
          maxLength: 300,
          description: 'Empresa: la decisión que tiene que apoyar el informe, en una frase.',
        },
        alcance: {
          type: 'string',
          maxLength: 1500,
          description: 'Empresa: qué entra, qué no entra y las limitaciones, resumidos.',
        },
        terminos: {
          type: 'string',
          maxLength: 1500,
          description:
            'Empresa: lo que pidió el cliente en sus términos de referencia, resumido. Con esto se ' +
            'revisa el informe antes de entregarlo: NO lo inventes.',
        },
      },
      additionalProperties: false,
    },
  },
});

const GUARDAR_CAPITULO = {
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description: 'Clave del capítulo, tal como aparece en listar_capitulos.',
    },
    texto: {
      type: 'string',
      minLength: 1,
      maxLength: 30000,
      description:
        'El texto del capítulo tal y como va a la tesis, en Markdown: ## para los ' +
        'subtítulos y párrafos separados por una línea en blanco. NADA de comentarios ' +
        'tuyos, ni «aquí tienes», ni notas tuyas entre corchetes —solo valen las claves de ' +
        'cita, [FALTA FUENTE] y la marca de una figura—: esto se convierte en el Word ' +
        'que el tesista entrega. Si pasa de 30.000 caracteres, mándalo por partes. ' +
        'LAS TABLAS van en Markdown y salen en el Word como tablas en formato APA, en un solo ' +
        'bloque sin líneas en blanco: «**Tabla 1**», en la línea siguiente «*Título de la tabla*», ' +
        'luego la cabecera «| Col A | Col B |», la fila «|---|---|», las filas, y si hace falta ' +
        '«*Nota.* …» justo debajo. Las celdas admiten citas con clave. NO armes tú un Word para ' +
        'tener las tablas: el servidor ya las pone. ' +
        'LAS FIGURAS, también en un solo bloque: «**Figura 1**», «*Título de la figura*», ' +
        '«[Insertar aquí la Figura 1: nombre-del-archivo.png]» y, si hace falta, «*Nota.* …». Si ' +
        'el gráfico se dibujó en "trabajar_en_r", PON EL NOMBRE DEL PNG TAL CUAL lo guardaste en ' +
        'la sesión: el Word lo incrusta ya en su sitio. Si la imagen es del tesista, el Word deja ' +
        'una marca resaltada donde la pegue él: dile cuál va en cada marca.',
    },
    anadir: {
      type: 'boolean',
      description:
        'Verdadero para pegarlo detrás de lo que ya había, en vez de reemplazarlo. ' +
        'Úsalo para las partes segunda y siguientes de un capítulo largo. ' +
        'Si el tesista corrigió el capítulo entero, mándalo completo SIN esta marca.',
    },
    seccion: {
      type: 'string',
      description:
        'Para CORREGIR un apartado ya guardado sin reenviar el capítulo: el principio de su ' +
        'subtítulo «## …» tal como está guardado («2.2. Bases teóricas»). El texto es ese apartado ' +
        'entero, empezando por su «## …», y sustituye solo a ese: los demás no se tocan.',
    },
    despuesDe: {
      type: 'string',
      description:
        'Para METER un apartado nuevo en su sitio y no al final: el principio del subtítulo ' +
        '«## …» del que va delante. El texto empieza por su «## …». No va con «seccion».',
    },
  },
  required: ['capitulo', 'texto'],
  additionalProperties: false,
};

const ESQUEMA_GUARDAR_CAPITULO = fromJsonSchema(GUARDAR_CAPITULO);

/**
 * El mismo esquema para el informe estudiantil: admite las claves de sus
 * secciones aparte y habla del informe y del estudiante, no de la tesis.
 */
const ESQUEMA_GUARDAR_CAPITULO_INFORME = fromJsonSchema({
  ...GUARDAR_CAPITULO,
  properties: {
    ...GUARDAR_CAPITULO.properties,
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo, tal como aparece en listar_capitulos, o la de una sección aparte ' +
        'del informe: «informe-resumen» o «informe-introduccion». Esas dos se escriben al final ' +
        'y el Word las pone delante.',
    },
    texto: {
      ...GUARDAR_CAPITULO.properties.texto,
      description: GUARDAR_CAPITULO.properties.texto.description
        .replaceAll('a la tesis', 'al informe')
        .replaceAll('el tesista', 'el estudiante'),
    },
  },
});

/**
 * Guardar lo acordado, para las sesiones de aprendizaje.
 *
 * Sin asesor, sin norma de citas y sin país de tesis: un docente que planifica
 * su curso no tiene nada de eso, y lo que Claude ve lo acaba rellenando. Los
 * campos de `datos` son los de `project.etapas` (`sesiones-fase*`).
 */
const {
  asesor: _asesor,
  estiloCitas: _estiloCitas,
  idiomaCitas: _idiomaCitas,
  ...AVANCE_SIN_TESIS
} = GUARDAR_AVANCE.properties;

const ESQUEMA_GUARDAR_AVANCE_DOCENTE = fromJsonSchema({
  ...GUARDAR_AVANCE,
  properties: {
    ...AVANCE_SIN_TESIS,
    estado: {
      ...GUARDAR_AVANCE.properties.estado,
      description:
        'Cómo queda esa fase. Marca LISTO SOLO si el docente ha dicho que la da por buena. No lo ' +
        'decidas tú porque hayáis escrito mucho.',
    },
    resumen: {
      ...GUARDAR_AVANCE.properties.resumen,
      description:
        'Qué quedó decidido, en dos o tres frases y en concreto: el tipo de institución, la escala, ' +
        'cuántas sesiones, qué se cambió. NO el texto de la fase: lo leerá el asistente que atienda ' +
        'al docente la próxima vez, que no habrá visto esta conversación.',
    },
    tema: { type: 'string', description: 'El nombre del curso, como sale en su sílabo.' },
    carrera: { type: 'string', description: 'El programa o la carrera, como sale en su sílabo.' },
    universidad: { type: 'string', description: 'La institución: universidad, instituto o escuela.' },
    autor: {
      type: 'string',
      description:
        'El docente, como debe salir en la portada del Word («Mg. Ana Quispe Flores»). Sin esto la ' +
        'portada sale con el nombre de la CUENTA: guárdalo en cuanto sepas que es otro.',
    },
    datos: {
      ...GUARDAR_AVANCE.properties.datos,
      description:
        'Lo mismo que el resumen pero por campos. Mándalo SIEMPRE que se fije uno de estos, además ' +
        'del resumen: el resumen se lee, los campos se usan. Las listas, enteras cada vez.\n\n' +
        'sesiones-fase0-silabo: alcance, desdeSemana, tipoInstitucion (eesp, iest, universidad u ' +
        'otra), pais, gestion, componente, cursoOModulo, programa, curso, ciclo, periodo (con su año: ' +
        '«2027-I»; da el año de la portada), creditos, horas, ' +
        'semanas, modalidad, competencias (lista), resultadoDelCurso, evaluacion, escala, ' +
        'notaMinima, enfoques (lista), areaSensible, unidadDePlanificacion (lista), duracionSesion, ' +
        'sesionesPorSemana, semanasDeInmersion, formatoPropio, secciones (lista), recursos, ' +
        'lenguas, guiasTecnicas (lista), competenciasCalificadas (lista).\n' +
        'sesiones-fase1-mapa: totalSesiones, sesiones (lista), semanasDeEvaluacion (lista), ' +
        'evidenciaFinal.\n' +
        'sesiones-fase2-sesiones: procesos (lista), estrategias (lista), grupo, hechas (lista).\n' +
        'sesiones-fase3-instrumentos: instrumentos (lista).\n' +
        'sesiones-fase4-materiales: materiales (lista).\n\n' +
        'Manda solo lo que se haya fijado; lo que no mandes se queda como estaba.',
    },
  },
});

/**
 * Guardar el texto, para las sesiones de aprendizaje: con tablas sin rótulo y
 * con la opción de guardar UNA sesión sin reenviar el capítulo entero (ver
 * `project.secciones`).
 */
const ESQUEMA_GUARDAR_CAPITULO_DOCENTE = fromJsonSchema({
  ...GUARDAR_CAPITULO,
  properties: {
    ...GUARDAR_CAPITULO.properties,
    texto: {
      ...GUARDAR_CAPITULO.properties.texto,
      description:
        'El texto tal y como va al Word del docente, en Markdown: ## para el título de cada sesión, ' +
        'instrumento o material (cada uno sale en su página), ### para sus apartados, y párrafos ' +
        'separados por una línea en blanco. NADA de comentarios tuyos ni notas entre corchetes: lo ' +
        'que falte, «por completar». LAS TABLAS van en Markdown, SIN rótulo «Tabla N» ni título en ' +
        'cursiva: una línea en blanco antes y la cabecera «| Col A | Col B |», la fila «|---|---|» y ' +
        'las filas. Si pasa de 30.000 caracteres, mándalo por partes.',
    },
    anadir: {
      ...GUARDAR_CAPITULO.properties.anadir,
      description:
        'Verdadero para pegarlo detrás de lo que ya había: la sesión siguiente, o la parte siguiente ' +
        'de un texto largo.',
    },
    seccion: {
      type: 'string',
      description:
        'Para CORREGIR una sesión, un instrumento o un material ya guardado: el principio de su título ' +
        '(«Sesión 11»). El texto es esa sección entera, empezando por su «## …», y sustituye solo a esa: ' +
        'las demás no se tocan. No hace falta reenviar el capítulo.',
    },
    despuesDe: {
      type: 'string',
      description:
        'Para METER una sesión nueva en su sitio (la que faltó entre la 12 y la 13): el principio del ' +
        'título de la que va delante («Sesión 12»). El texto empieza por su «## …». No va con «seccion».',
    },
  },
});

const ESQUEMA_GUARDAR_ANALISIS = fromJsonSchema({
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo de resultados. Normalmente «analisis-datos-rstudio» en tesis o ' +
        '«articulo-fase5-resultados» en artículo.',
    },
    script: {
      type: 'string',
      maxLength: 30000,
      description:
        'El script de R que le pasaste al tesista, tal cual. Se guarda sin ejecutarlo: sirve ' +
        'para poder responder dentro de un año de dónde salió cada número.',
    },
    salida: {
      type: 'string',
      maxLength: 30000,
      description: 'Lo que le devolvió la consola de R, pegado tal cual, sin resumir.',
    },
    resultados: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Las cifras que van a aparecer en el texto, una por línea y con su etiqueta: ' +
        '«alfa de Cronbach = 0.87», «R2 = 0.4231», «p = 0.003», «beta = -0.31». ' +
        'SÁCALAS DE LA SALIDA que pegó el tesista, no de memoria. A partir de aquí, cualquier ' +
        'número que escribas en el capítulo y no esté en esta lista sale marcado en el repaso. ' +
        'SE SUMAN a las que ya había: manda solo las que falten, no la lista entera. Caben ' +
        `${etapas.MAXIMO_CIFRAS} por capítulo, y si pasas se te dice cuáles quedaron fuera.`,
    },
    reemplazar: {
      type: 'boolean',
      description:
        'Solo para empezar de cero: borra las cifras guardadas y deja únicamente las de esta ' +
        'llamada. Úsalo si se guardaron cifras equivocadas. Si no lo pones, se suman.',
    },
  },
  required: ['capitulo'],
  additionalProperties: false,
});

const ESQUEMA_VER_ANALISIS = fromJsonSchema({
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo. Déjala vacía para el de resultados del método, que es donde ' +
        'cae lo que se corre con trabajar_en_r.',
    },
    // Lista cerrada a propósito. Un texto libre sobre la consola de R devuelve
    // el bloque equivocado sin avisar: «ANOVA» casa con el veredicto de
    // normalidad, que nombra tres pruebas, y «Pearson» casa también con el
    // chi-cuadrado, que R llama «Pearson's Chi-squared test».
    bloque: {
      type: 'string',
      enum: [
        ...bloquesDeAnalisis.claves(),
        'script',
        'todo',
      ],
      description:
        'Qué parte quieres. Sin esto se devuelve el índice de lo que hay. "script" da el ' +
        'guion de R; "todo", la consola entera.',
    },
    desde: {
      type: 'integer',
      minimum: 1,
      description:
        'Primera línea de consola de un tramo pedido a mano, para lo que no cae en ningún ' +
        'bloque. Los números de línea salen del índice.',
    },
    hasta: {
      type: 'integer',
      minimum: 1,
      description: `Última línea del tramo. Se sirven ${bloquesDeAnalisis.MAXIMO_LINEAS} como máximo por petición.`,
    },
  },
  additionalProperties: false,
});

const ESQUEMA_TRABAJAR_EN_R = fromJsonSchema({
  type: 'object',
  properties: {
    codigo: {
      type: 'string',
      maxLength: 20000,
      description:
        'El código de R que ejecutar, tal cual. Varias líneas valen: se ejecutan en orden, como ' +
        'en la consola, y se para en el primer error. Déjalo vacío para ver qué hay en la sesión.',
    },
    spss: {
      type: 'string',
      maxLength: 20000,
      description:
        'Sintaxis de SPSS que se ejecuta de verdad en PSPP sobre los datos de la sesión, que ya están ' +
        'abiertos (sin GET FILE ni rutas). Va sola, sin codigo en la misma llamada. Ver SPSS en la ' +
        'descripción de la herramienta.',
    },
    reiniciar: {
      type: 'boolean',
      description:
        'Borra todos los objetos y el guion y vuelve a leer sus datos desde el archivo. Solo si la ' +
        'sesión quedó enredada, no antes de cada prueba.',
    },
    descargar: {
      type: 'string',
      description:
        'Nombre de un archivo de la sesión para darle al tesista un enlace de descarga: ' +
        '«resultados.csv», «figura1.png» o «graficos/grafico-01.png». Los que hay salen en la respuesta.',
    },
    subir: {
      type: 'boolean',
      description:
        'Un enlace para subir OTRO archivo aunque la sesión ya tenga datos: su matriz corregida, o ' +
        'el exporte de Scopus o WoS para un mapeo bibliométrico. Lo que suba reemplaza lo que hay ' +
        'en la sesión: díselo antes. Sin datos en la sesión, el enlace sale solo.',
    },
    informe: {
      type: 'object',
      description:
        'SOLO cuando el tesista pida el informe o el capítulo de resultados en Word. Mándalo solo, ' +
        'sin código en la misma llamada. Ver INFORME EN WORD en la descripción de la herramienta.',
      properties: {
        titulo: {
          type: 'string',
          maxLength: 200,
          description: 'El título, un renglón por línea: «CAPÍTULO IV\nRESULTADOS» o «Informe de resultados».',
        },
        texto: {
          type: 'string',
          minLength: 1,
          maxLength: 60000,
          description:
            'El informe en Markdown, con las tablas y las figuras en la sintaxis de la descripción y las ' +
            'citas con las claves de sus fuentes.',
        },
        norma: {
          type: 'string',
          enum: normas.IDS_DE_NORMA,
          description:
            'La norma de citas que eligió el tesista para este informe. PREGÚNTASELA si su proyecto no ' +
            'tiene una. Sin ella sale la de su proyecto, o APA 7.',
        },
      },
      required: ['texto'],
      additionalProperties: false,
    },
    guia: { type: 'boolean', description: 'true: devuelve solo cómo se usa esta herramienta, sin hacer nada más.' },
  },
  additionalProperties: false,
});

const VER_CAPITULO = {
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description: 'Clave del capítulo, tal como aparece en mi_proyecto.',
    },
    texto: {
      type: 'boolean',
      description:
        'Verdadero para leer el TEXTO GUARDADO del capítulo en vez de lo acordado. Úsalo para ' +
        'escribir contra lo que ya está escrito —la Discusión contra los Resultados, las ' +
        'Conclusiones contra todo lo anterior— en vez de pedirle al tesista que lo pegue.',
    },
    parte: {
      type: 'integer',
      minimum: 1,
      description:
        'Con "texto": qué parte leer. Un capítulo largo sale por partes; la respuesta dice ' +
        'cuántas hay y cuál pedir después. Por omisión, la primera.',
    },
    numerado: {
      type: 'boolean',
      description:
        'Con "texto": true, el texto sale con cada párrafo numerado (¶7), para cambiar párrafos sueltos ' +
        'con "reescribir_parrafos" sin volver a guardar el capítulo entero.',
    },
    desde: {
      type: 'integer',
      minimum: 1,
      description: 'Con "numerado": el número de párrafo desde el que seguir leyendo.',
    },
  },
  required: ['capitulo'],
  additionalProperties: false,
};

const ESQUEMA_VER_CAPITULO = fromJsonSchema(VER_CAPITULO);

/**
 * El mismo esquema para las sesiones de aprendizaje: además, leer UNA sesión.
 *
 * Un capítulo de 32 sesiones son diez partes; para corregir la 11 basta leer la
 * 11. Aparte y no en el de siempre: una propiedad que Claude ve la acaba usando,
 * y en una tesis no hay secciones que pedir así.
 */
const ESQUEMA_VER_CAPITULO_DOCENTE = fromJsonSchema({
  ...VER_CAPITULO,
  properties: {
    ...VER_CAPITULO.properties,
    texto: {
      ...VER_CAPITULO.properties.texto,
      description:
        'Verdadero para leer el TEXTO GUARDADO del capítulo en vez de lo acordado: la ficha del ' +
        'curso, el mapa, las sesiones ya guardadas.',
    },
    seccion: {
      type: 'string',
      description:
        'Con "texto": solo esa sesión, instrumento o material, por el principio de su título ' +
        '(«Sesión 11», «Rúbrica · Informe U2»). La respuesta trae también la lista de las que hay.',
    },
  },
});

const ESQUEMA_REVISAR_EVIDENCIA = fromJsonSchema({
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo a revisar. Si lo omites se revisa todo lo escrito, que es lo ' +
        'que conviene antes de entregar.',
    },
  },
  additionalProperties: false,
});

const ESQUEMA_REDACTAR = fromJsonSchema({
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description:
        'Clave del capítulo o de la herramienta de apoyo, tal como aparece en listar_capitulos.',
    },
    mensaje: {
      type: 'string',
      minLength: 1,
      description: 'Lo que el tesista quiere hacer, o su respuesta al paso anterior.',
    },
    paso: {
      type: 'integer',
      minimum: 1,
      description:
        'Solo en los capítulos que se entregan como método: número del tramo que quieres. ' +
        'Si lo omites, se sirve el siguiente al último que recibiste.',
    },
    referencia: {
      type: 'string',
      description:
        'Solo en los capítulos que se entregan como método: nombre del material de apoyo ' +
        'que quieres, tal como aparece en el listado del capítulo.',
    },
    sesion: {
      type: 'string',
      description:
        'Identificador de esta conversación, elegido por ti: invéntalo la primera vez ' +
        'y repite el mismo en todas las llamadas del mismo hilo, para no empezar de cero. ' +
        'Usa uno distinto para cada conversación nueva.',
    },
    tema: {
      type: 'string',
      maxLength: 500,
      description:
        'De qué trata la investigación de ESTA conversación: su título o sus variables, en ' +
        'palabras del tesista. MÁNDALO SIEMPRE, salvo en la fase del tema (la primera), donde ' +
        'todavía se está eligiendo. El método es para una sola investigación: el servidor lo ' +
        'compara con el tema guardado.',
    },
  },
  required: ['capitulo', 'mensaje'],
  additionalProperties: false,
});


const ESQUEMA_VERIFICAR_CITAS = fromJsonSchema({
  type: 'object',
  properties: {
    capitulo: {
      type: 'string',
      description: 'Clave del capítulo. Si lo omites, todas las citas de lo escrito.',
    },
    cuantas: {
      type: 'integer',
      minimum: 1,
      maximum: 10,
      description:
        'Cuántas citas por revisar enseñar de una vez. Por omisión, 3: el autor tiene que abrir ' +
        'y leer cada una, y más de tres a la vez no se leen.',
    },
    confirmar: {
      type: 'array',
      maxItems: 20,
      description:
        'Lo que el AUTOR respondió después de leer cada fuente. Solo con su respuesta: nunca lo ' +
        'rellenes tú por haber leído el resumen.',
      items: {
        type: 'object',
        properties: {
          clave: { type: 'string', description: 'La clave de la fuente: «AR1A2B3C4D».' },
          capitulo: {
            type: 'string',
            description: 'Clave del capítulo donde se cita, tal como sale en la lista.',
          },
          estado: {
            type: 'string',
            enum: ['lo_dice', 'no_lo_dice', 'no_pude_leer'],
            description:
              '«lo_dice»: la leyó y dice eso. «no_lo_dice»: la leyó y no lo dice, o dice otra ' +
              'cosa. «no_pude_leer»: no pudo abrirla (de pago, enlace roto).',
          },
          nota: {
            type: 'string',
            maxLength: 400,
            description: 'Lo que el autor quiera anotar: «dice 42 %, no 45 %», «en la p. 12».',
          },
        },
        required: ['clave', 'capitulo', 'estado'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
});

module.exports = { ESQUEMA_TESIS_PERUANAS, ESQUEMA_FUENTES, ESQUEMA_ANADIR, ESQUEMA_ANADIR_REVISION, ESQUEMA_MIS_FUENTES, ESQUEMA_BOLA, ESQUEMA_LITERATURA, ESQUEMA_SCOPUS, ESQUEMA_GUARDAR_SCOPUS, ESQUEMA_CORPUS, ESQUEMA_REVISTA, GUARDAR_AVANCE, ESQUEMA_GUARDAR_AVANCE, ESQUEMA_GUARDAR_AVANCE_TSP, ESQUEMA_GUARDAR_AVANCE_LIBRO, ESQUEMA_GUARDAR_AVANCE_INFORME, GUARDAR_CAPITULO, ESQUEMA_GUARDAR_CAPITULO, ESQUEMA_GUARDAR_CAPITULO_INFORME, ESQUEMA_GUARDAR_ANALISIS, ESQUEMA_VER_ANALISIS, ESQUEMA_TRABAJAR_EN_R, ESQUEMA_VER_CAPITULO, ESQUEMA_REVISAR_EVIDENCIA, ESQUEMA_VERIFICAR_CITAS, ESQUEMA_REDACTAR, ESQUEMA_GUARDAR_AVANCE_DOCENTE, ESQUEMA_GUARDAR_CAPITULO_DOCENTE, ESQUEMA_VER_CAPITULO_DOCENTE };
