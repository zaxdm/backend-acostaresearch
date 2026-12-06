'use strict';

const logger = require('../../config/logger');
const { AppError, ValidationError, NotFoundError, ConflictError } = require('../../shared/errors/AppError');
const { ERROR_CODES } = require('../../config/constants');
const parser = require('./scopus.parser');
const openalex = require('./openalex.client');
const crossref = require('./crossref.client');
const isbnCliente = require('./isbn.client');
const { normalizar } = require('./zotero.mapper');
const propiasRepository = require('./propias.repository');
const { clavesCitadas } = require('./citadas');
const bibliotecaRepository = require('../zotero/biblioteca.repository');
const mendeleyRepository = require('../mendeley/mendeley.repository');

const recortar = (valor, largo) => {
  const texto = String(valor ?? '').trim();
  return texto ? texto.slice(0, largo) : null;
};

/**
 * De ficha de OpenAlex a fila de la tabla.
 *
 * Es la misma forma que produce el lector de exports —mismas columnas, misma
 * identidad por DOI, mismo `busqueda` normalizado—, y a propósito: las dos vías
 * entran a la misma tabla y tienen que ser indistinguibles una vez dentro. Si
 * no lo fueran, buscar encontraría unas y otras no según por dónde entraron.
 */
function comoFila(ficha) {
  const etiquetas = recortar(ficha.tags, 500) ?? '';

  const fila = {
    zoteroKey: null,
    version: 0,
    origin: 'SCOPUS',
    // Por el DOI cuando lo tiene, que es como se cruza con lo que entró por
    // otra puerta. Sin él —pasa en revistas de SciELO—, por su identificador
    // de OpenAlex, que es estable.
    sourceRef: (ficha.doi ? `doi:${ficha.doi.toLowerCase()}` : `openalex:${ficha.id}`).slice(0, 200),
    itemType: recortar(ficha.itemType, 40) ?? 'article',
    title: recortar(ficha.title, 500) ?? '(sin título)',
    authors: recortar(ficha.authors, 500) ?? '',
    year: ficha.year ?? null,
    source: recortar(ficha.source, 300),
    volume: recortar(ficha.volume, 40),
    issue: recortar(ficha.issue, 40),
    pages: recortar(ficha.pages, 40),
    doi: recortar(ficha.doi, 200),
    url: recortar(ficha.url, 500),
    abstract: ficha.abstract || null,
    // Sin nota, como todo lo que no escribió Acosta. El conector se apoya en esa
    // diferencia para no presentarlas como material curado.
    notes: null,
    tags: etiquetas,
  };

  fila.busqueda = normalizar(
    [fila.title, fila.authors, fila.source, fila.year, fila.abstract, etiquetas]
      .filter(Boolean)
      .join(' '),
  );

  return fila;
}

/**
 * La biblioteca propia de cada comprador.
 *
 * POR QUÉ UN ARCHIVO Y NO LA API DE SCOPUS
 * ----------------------------------------
 * La API de Elsevier exige que la INSTITUCIÓN esté suscrita y un token atado a
 * ella, y su acuerdo de servicio prohíbe almacenar su contenido de forma
 * sistemática y darle acceso a terceros. Este producto se vende, así que esa
 * puerta no está cerrada por precio sino por licencia, y no hay ingeniería que
 * la rodee.
 *
 * Existe de todas formas `modules/scopus/`, que conecta, busca e importa por la
 * API, y que entra en esta misma tabla por `guardarLote`. Está APAGADO justo por
 * lo de arriba. Se añadió AL LADO de esta vía y no en su lugar: esta funciona
 * sin depender de nadie, y por eso es la que no se toca. Ver `docs/scopus-api.md`.
 *
 * Pero no hace falta: el tesista SÍ tiene Scopus, por su universidad. El método
 * ya le arma la ecuación de búsqueda para que la pegue allí; lo único que
 * faltaba era por dónde subir lo que exporta. Un archivo no necesita
 * credenciales de terceros, ni cifrarlas, ni una cola de sincronización, ni
 * lidiar con claves que caducan.
 *
 * QUÉ NO SE HACE CON ESAS FUENTES
 * -------------------------------
 * No se funden con el fondo de la casa ni se le sirven a nadie más. Ese export
 * lo descargó él con la suscripción de su universidad: cargarlo a su propia
 * biblioteca es una cosa y repartirlo entre otros compradores es otra muy
 * distinta. Por eso el dueño va en la fila, y por eso se borra con la cuenta.
 */

/** Lo que se acepta subir. El formato real lo decide el lector, no esto. */
const TIPOS = [
  'text/csv',
  'application/csv',
  'text/plain',
  'application/x-research-info-systems',
  'application/x-bibtex',
  'text/x-bibtex',
  'application/octet-stream',
];

/** Cuántos DOIs se aceptan de una tacada. Cada uno es una consulta a OpenAlex. */
const MAXIMO_DOIS = 60;

/** Cuánto espera el conector a que su Zotero o su Mendeley se pongan al día. */
const ESPERA_AL_DIA_MS = 25_000;

/** Lo traído hace menos que esto no se vuelve a pedir al ponerlo al día. */
const RECIEN_TRAIDA_MS = 60_000;

/** Lo que se le dedica al catálogo de libros en una llamada (ver importarPorIsbn). */
const ESPERA_CATALOGO_MS = 40_000;

/** Cuántas fichas escritas a mano de una vez: una tanda de PDF sin DOI. */
const MAXIMO_A_MANO = 20;

/**
 * Los tipos que se ofrecen al escribir una ficha a mano, con el nombre que
 * entienden la bibliografía del Word y el BibTeX (ver `tipoCsl`).
 */
const TIPOS_A_MANO = {
  articulo: 'journalArticle',
  tesis: 'thesis',
  libro: 'book',
  informe: 'report',
  otro: 'document',
};

/** Lo de su Zotero o su Mendeley se corrige allí: la sincronización lo pisaría. */
function noEsDeSuGestor(fila, accion) {
  const gestor = { ZOTERO: 'Zotero', MENDELEY: 'Mendeley' }[fila.origin];
  if (!gestor) return;
  throw new ConflictError(
    `Esa fuente viene de tu ${gestor}: para ${accion}la hazlo allí y se actualizará aquí sola.`,
    ERROR_CODES.VALIDATION_ERROR,
  );
}

/** Cuántos de SciELO de una vez: los mismos que una página de Scopus. */
const MAXIMO_SCIELO = 25;


/**
 * Cuántas semillas se usan como mucho, y cuántas hacen falta como mínimo.
 *
 * El mínimo no es prudencia: con tres fuentes, «lo que citan en común» es
 * cualquier cosa que dos de ellas mencionen de pasada, y el resultado es ruido
 * presentado con autoridad. El máximo son dos peticiones a OpenAlex.
 */
const SEMILLAS_MAXIMAS = 100;
const SEMILLAS_MINIMAS = 5;

/** Cuántas fuentes suyas tienen que citar algo para que merezca aparecer. */
const CITAS_MINIMAS = 2;

/**
 * La bola de nieve: qué más leer, a partir de lo que ya tiene.
 *
 * POR QUÉ ESTO Y NO OTRA BÚSQUEDA POR PALABRAS
 * --------------------------------------------
 * Buscar por palabras solo encuentra lo que sabes nombrar. Un tesista que
 * escribe «clima organizacional» no da con lo que su campo publica como
 * «organizational climate» o «psychological safety», que es justo lo que su
 * jurado espera ver citado. Sus propias fuentes, en cambio, ya están en la
 * conversación de su campo: preguntando a quién citan y quién las cita se llega
 * a esos trabajos sin tener que acertar la palabra.
 *
 * Es además un método declarable: en metodología de revisión se llama
 * *snowballing* y tiene guías publicadas, así que puede escribirlo en su
 * capítulo III en vez de esconderlo.
 *
 * HACIA ATRÁS Y HACIA DELANTE, QUE NO SIRVEN PARA LO MISMO
 * --------------------------------------------------------
 * Hacia atrás se ordena por CUÁNTAS DE SUS FUENTES lo citan, no por cuántas
 * citas tiene en el mundo. Eso es lo que distingue al clásico de su tema del
 * clásico de otro: si doce de sus cuarenta fuentes citan el mismo trabajo, ese
 * trabajo es fundacional PARA ÉL.
 *
 * Hacia delante se ordena por fecha, porque sirve para lo contrario: no quedarse
 * en 2019 cuando el jurado va a mirar si hay algo de los dos últimos años. Pero
 * primero los que citan a VARIAS de sus fuentes, por el mismo motivo que hacia
 * atrás: si no, una sola fuente de método con miles de citas llena la lista con
 * lo último de otro campo.
 */
async function boladeNieve(userId, { desdeAnio = null, cuantas = 8 } = {}) {
  const semillas = await propiasRepository.doisDe(userId, SEMILLAS_MAXIMAS);

  if (semillas.length < SEMILLAS_MINIMAS) {
    throw new ValidationError(
      `La bola de nieve parte de las fuentes que ya tienes, y ahora mismo tienes ${semillas.length} ` +
        `con DOI. Con menos de ${SEMILLAS_MINIMAS} lo que sale es ruido. Sube primero un export ` +
        'de tu búsqueda o conecta tu Zotero.',
    );
  }

  const obras = await openalex.referenciasDe(semillas);
  if (obras.length === 0) return { semillas: 0, atras: [], adelante: [], caida: true };

  // Lo que ya es suyo no puede volver a proponérsele: ni por identificador —las
  // semillas mismas— ni por DOI, que es como se reconoce la misma fuente
  // entrada por dos caminos distintos.
  const suyasPorId = new Set(obras.map((obra) => obra.id));
  const suyasPorDoi = new Set(semillas.map((doi) => String(doi).toLowerCase()));

  const cuenta = new Map();
  for (const obra of obras) {
    for (const referencia of obra.referencias) {
      if (suyasPorId.has(referencia)) continue;
      cuenta.set(referencia, (cuenta.get(referencia) ?? 0) + 1);
    }
  }

  const masCitadas = [...cuenta.entries()]
    .filter(([, veces]) => veces >= CITAS_MINIMAS)
    .sort((a, b) => b[1] - a[1])
    // Se piden más de las que se van a enseñar: algunas se caerán por no tener
    // DOI o por ser ya suyas, y quedarse corto obligaría a una segunda vuelta.
    .slice(0, cuantas * 3);

  const fichas = await openalex.porIds(masCitadas.map(([id]) => id));
  const porId = new Map(fichas.map((ficha) => [ficha.id, ficha]));

  const atras = masCitadas
    .map(([id, veces]) => {
      const ficha = porId.get(id);
      return ficha ? { ...ficha, tuyasQueLoCitan: veces } : null;
    })
    .filter((ficha) => ficha && ficha.doi && !suyasPorDoi.has(ficha.doi.toLowerCase()))
    .slice(0, cuantas);

  /*
   * Hacia delante, primero los que citan a VARIAS de sus fuentes.
   *
   * El filtro de OpenAlex es un O —basta citar a una—, y casi toda biblioteca
   * de tesis lleva una fuente de método con decenas de miles de citas de todos
   * los campos: el G*Power del cálculo de muestra, un BLAST que se coló de un
   * trabajo prestado. Ordenado solo por fecha, la lista se llenaba con lo
   * último publicado en química o en biología molecular. Le pasó a una tesis de
   * escalas de redes sociales: los tres de arriba eran estructura de alta
   * presión del CaMg2Bi2, ácidos nucleicos PEGilados y extracción
   * enantioselectiva. Nada que ver, y el tesista no tiene por qué saber por qué.
   *
   * Es el mismo criterio del lado de atrás: lo que tocan dos de sus fuentes es
   * de su tema; lo que toca una puede ser de cualquier cosa. Dentro de cada
   * grupo se conserva el orden por fecha, que es para lo que sirve este lado, y
   * si no hay bastantes con dos se completa con los demás en vez de dejarlo
   * corto: media lista buena es mejor que ninguna.
   */
  const candidatos = (
    await openalex.citanA(
      obras.map((obra) => obra.id),
      { desdeAnio, cuantas: cuantas * 3 },
    )
  ).filter((ficha) => ficha.doi && !suyasPorDoi.has(ficha.doi.toLowerCase()));

  const deSuTema = candidatos.filter((ficha) => (ficha.tuyasQueCita ?? 0) >= CITAS_MINIMAS);
  const elResto = candidatos.filter((ficha) => (ficha.tuyasQueCita ?? 0) < CITAS_MINIMAS);

  const adelante = [...deSuTema, ...elResto].slice(0, cuantas);

  logger.info(
    { userId, semillas: obras.length, atras: atras.length, adelante: adelante.length },
    'Bola de nieve desde las fuentes de un comprador',
  );

  return { semillas: obras.length, atras, adelante, caida: false };
}

/** Cuántas fuentes se enseñan por página en la conversación. */
const POR_PAGINA = 40;

/** Con la ficha entera (para la matriz del asesor) caben menos por página. */
const POR_PAGINA_DETALLE = 10;

/**
 * Su biblioteca por páginas, con de dónde viene cada parte.
 *
 * Existe porque el tesista que conectó su Zotero pregunta por él con esas
 * palabras —«entra a mi carpeta de Zotero»— y ninguna herramienta respondía a
 * eso: todas pedían un tema. El asistente concluía que no tenía acceso a su
 * Zotero, teniendo sus quinientas fuentes a una consulta de distancia.
 *
 * Va con el estado de la conexión porque es lo que explica una lista vacía o
 * corta: que no eligió colección, que se está trayendo, que Zotero la revocó.
 */
async function biblioteca(userId, { pagina = 1, origen = 'todas', detalle = false } = {}) {
  const numero = Math.max(Math.trunc(Number(pagina)) || 1, 1);
  const porPagina = detalle ? POR_PAGINA_DETALLE : POR_PAGINA;

  const [total, deZotero, deMendeley, cuenta, cuentaMendeley] = await Promise.all([
    propiasRepository.contar(userId),
    propiasRepository.contarDeZotero(userId),
    propiasRepository.contarDeMendeley(userId),
    bibliotecaRepository.deUsuario(userId),
    mendeleyRepository.deUsuario(userId),
  ]);

  const listado = await propiasRepository.pagina(userId, {
    saltar: (numero - 1) * porPagina,
    tomar: porPagina,
    origen,
    detalle,
  });

  return {
    total,
    deZotero,
    deMendeley,
    subidas: total - deZotero - deMendeley,
    zotero: cuenta
      ? {
          coleccion: cuenta.collectionName,
          ultima: cuenta.lastRunAt,
          trayendo: Boolean(cuenta.runningSince),
          error: cuenta.lastError,
        }
      : null,
    // La misma forma que `zotero`, con la carpeta en `coleccion`: el conector
    // arma los avisos de las dos con el mismo código.
    mendeley: cuentaMendeley
      ? {
          coleccion: cuentaMendeley.folderName,
          ultima: cuentaMendeley.lastRunAt,
          trayendo: Boolean(cuentaMendeley.runningSince),
          error: cuentaMendeley.lastError,
        }
      : null,
    origen,
    pagina: numero,
    paginas: Math.max(Math.ceil(listado.total / porPagina), 1),
    enElFiltro: listado.total,
    desde: (numero - 1) * porPagina + 1,
    fuentes: listado.fuentes,
  };
}

const propiasService = {
  boladeNieve,
  biblioteca,
  TIPOS,
  MAXIMO_DOIS,
  MAXIMO_A_MANO,
  TIPOS_A_MANO,

  resumen(userId) {
    return propiasRepository.resumen(userId);
  },

  /** Todas sus fuentes, para descargarlas. Ver `propiasRepository.todas`. */
  async paraDescargar(userId) {
    const filas = await propiasRepository.todas(userId);
    return filas.map((f) => ({
      clave: f.ref,
      tipo: f.itemType,
      titulo: f.title,
      autores: f.authors,
      anio: f.year,
      fuente: f.source,
      volumen: f.volume,
      numero: f.issue,
      paginas: f.pages,
      doi: f.doi,
      enlace: f.url,
      resumen: f.abstract,
      origen: f.origin,
    }));
  },

  /**
   * Fuentes a partir de los DOIs que el navegador sacó de unos PDFs.
   *
   * POR QUÉ LLEGAN DOIs Y NO PDFs
   * -----------------------------
   * El PDF se lee en el navegador del tesista y no sale de su equipo. De él solo
   * viaja el DOI: veinte caracteres en vez de tres megas. Eso ahorra a la vez el
   * ancho de banda, el almacenamiento, el trabajo de este servidor y —lo que más
   * pesa— tener aquí copias de artículos con copyright que él descargó con el
   * acceso de su universidad.
   *
   * PARA QUÉ SIRVE, EN TOKENS
   * -------------------------
   * Un artículo de 40 páginas dentro de una conversación de Claude son unos
   * 25.000 tokens. La ficha equivalente son 250. Cien veces menos, y por seis
   * fuentes es la diferencia entre caber en una conversación y no caber.
   *
   * LO QUE NO RESUELVE, DICHO AQUÍ PARA QUE NO SE OLVIDE
   * ---------------------------------------------------
   * Esto sirve para CITAR un artículo, no para que el asistente lo LEA. El
   * resumen no dice con qué muestra se hizo ni qué prueba estadística se aplicó.
   * Para eso sigue haciendo falta el texto completo, que es otra decisión y no
   * está tomada.
   */
  async importarPorDoi({ userId, dois }) {
    const lista = [...new Set((dois ?? []).map((d) => String(d).trim()).filter(Boolean))];

    if (lista.length === 0) {
      throw new ValidationError('No llegó ningún DOI que buscar.');
    }

    if (lista.length > MAXIMO_DOIS) {
      throw new ValidationError(
        `Son demasiados de una vez: el máximo es ${MAXIMO_DOIS}. Sube los PDF en dos tandas.`,
      );
    }

    const tiene = await propiasRepository.contar(userId);
    if (tiene + lista.length > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}).`,
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const filas = [];
    const noEncontrados = [];

    // De una en una y no en paralelo: son consultas a un servicio ajeno y
    // gratuito, y lanzarle sesenta a la vez es la forma de que empiece a
    // rechazarlas. Sesenta secuenciales son unos segundos.
    for (const doi of lista) {
      // OpenAlex primero: es el que trae resumen, y sin resumen la ficha sirve
      // para citar pero no para que el asistente la encuentre.
      const deOpenAlex = await openalex.porDoi(doi);

      // Crossref cubre dos huecos distintos. Si OpenAlex no conoce el DOI
      // —pasa con lo recién publicado, que tarda días en indexarse allí y en
      // Crossref existe desde el primer minuto— es la única ficha que habrá. Y
      // si lo conoce pero sin volumen ni páginas, las completa: es el registro
      // donde el editor las depositó, y sin ellas la referencia no está
      // completa en APA.
      //
      // Y se le pregunta siempre, no solo cuando falta algo: los autores de
      // OpenAlex llegan como nombre entero y hay que adivinar el apellido. Esta
      // ficha acaba en la bibliografía del Word, y ahí salían «F. Larcker, D.».
      const deCrossref = await crossref.porDoi(doi);
      const ficha = deOpenAlex
        ? crossref.unir(deOpenAlex, deCrossref, { preferirSusAutores: true })
        : deCrossref;

      if (!ficha) {
        noEncontrados.push(doi);
        continue;
      }
      filas.push(comoFila(ficha));
    }

    if (filas.length === 0) {
      throw new ValidationError(
        'No encontramos ninguno de esos DOI en el catálogo abierto. Comprueba que estén bien ' +
          'copiados, o añade esas fuentes desde el export de tu base de datos.',
      );
    }

    const { guardadas, repetidas } = await propiasRepository.guardarLote(userId, filas);

    logger.info(
      { userId, pedidos: lista.length, guardadas, repetidas, sinFicha: noEncontrados.length },
      'Fuentes propias importadas por DOI',
    );

    return {
      pedidos: lista.length,
      guardadas,
      repetidas,
      /** Los que OpenAlex no conoce. Se devuelven para poder nombrarlos. */
      noEncontrados,
      total: tiene + guardadas,
      sinResumenEnTotal: await propiasRepository.contarSinResumen(userId),
    };
  },

  /**
   * Libros por su ISBN, desde la conversación.
   *
   * Lo mismo que `importarPorDoi` para lo que no tiene DOI: el ISBN y nada más,
   * la ficha la da `isbn.client` (la lista revisada de clásicos o el catálogo
   * abierto). La identidad es el ISBN, así que guardarlo dos veces refresca la
   * ficha en vez de duplicarla.
   */
  async importarPorIsbn({ userId, isbns }) {
    const lista = [...new Set((isbns ?? []).map((i) => String(i).trim()).filter(Boolean))];

    if (lista.length === 0) {
      throw new ValidationError('No llegó ningún ISBN que buscar.');
    }
    if (lista.length > MAXIMO_DOIS) {
      throw new ValidationError(`Son demasiados de una vez: el máximo es ${MAXIMO_DOIS}.`);
    }

    const tiene = await propiasRepository.contar(userId);
    if (tiene + lista.length > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}).`,
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const filas = [];
    const invalidos = [];
    const noEncontrados = [];
    const sinAutor = [];
    /** Las que el catálogo no contestó: se pueden reintentar. */
    const sinRespuesta = [];
    /** Las que no son de la lista revisada: el conector se las enseña al tesista. */
    const delCatalogo = [];
    const vistos = new Set();

    // De uno en uno, por lo mismo que los DOI: es un servicio ajeno y gratuito.
    // Pasado ESPERA_CATALOGO_MS ya no se le pregunta al catálogo: la herramienta
    // tiene que contestar a Claude, y lo que falte se reintenta en otra llamada.
    const limite = Date.now() + ESPERA_CATALOGO_MS;
    for (const crudo of lista) {
      const resultado = await isbnCliente.porIsbn(crudo, { consultarCatalogo: Date.now() < limite });
      if (!resultado.ficha) {
        if (resultado.motivo === 'invalido') invalidos.push(resultado.isbn);
        else if (resultado.motivo === 'sinAutor') sinAutor.push(resultado.titulo ? `«${resultado.titulo}» (${resultado.isbn})` : resultado.isbn);
        else if (resultado.motivo === 'sinRespuesta') sinRespuesta.push(resultado.isbn);
        else noEncontrados.push(resultado.isbn);
        continue;
      }
      if (vistos.has(resultado.isbn)) continue;
      vistos.add(resultado.isbn);
      if (resultado.delCatalogo) delCatalogo.push(resultado.ficha);

      const fila = comoFila({ ...resultado.ficha, doi: null, id: resultado.isbn });
      fila.sourceRef = `isbn:${resultado.isbn}`;
      filas.push(fila);
    }

    const { guardadas, repetidas } =
      filas.length > 0 ? await propiasRepository.guardarLote(userId, filas) : { guardadas: 0, repetidas: 0 };

    logger.info(
      { userId, pedidos: lista.length, guardadas, repetidas, invalidos: invalidos.length, noEncontrados: noEncontrados.length, sinAutor: sinAutor.length, sinRespuesta: sinRespuesta.length },
      'Fuentes propias importadas por ISBN',
    );

    return {
      pedidos: lista.length,
      guardadas,
      repetidas,
      invalidos,
      noEncontrados,
      sinAutor,
      sinRespuesta,
      delCatalogo,
      total: tiene + guardadas,
    };
  },

  /**
   * Trae en este momento lo nuevo de su Zotero y de su Mendeley.
   *
   * Hasta el 6-dic-2026, si el tesista acababa de añadir un libro a su Zotero,
   * el asistente le mandaba a la web a pulsar «Actualizar ahora» y volver. Esto
   * lo hace el conector, sin que salga de la conversación.
   *
   * Se espera como mucho `ESPERA_AL_DIA_MS` por cada uno: una biblioteca grande
   * puede tardar más, y entonces la pasada sigue sola y se le dice. Lo que se
   * trajo hace menos de `RECIEN_TRAIDA_MS` no se vuelve a pedir: dos llamadas
   * seguidas no deben ser dos pasadas a Zotero.
   */
  async ponerAlDia(userId) {
    // Al llamarlo y no arriba: los dos servicios de gestores leen este módulo
    // por sus repositorios, y así no hay vuelta en la carga.
    const zotero = require('../zotero/biblioteca.service');
    const mendeley = require('../mendeley/mendeley.service');

    const [cuenta, cuentaMendeley] = await Promise.all([
      bibliotecaRepository.deUsuario(userId),
      mendeleyRepository.deUsuario(userId),
    ]);

    const recien = (fecha) => fecha && Date.now() - new Date(fecha).getTime() < RECIEN_TRAIDA_MS;

    const traer = async (nombre, servicio, puede) => {
      if (!puede) return null;
      const pasada = servicio.sincronizar(userId);
      // Si se pasa del tiempo sigue sola: que su fallo no quede sin atender.
      pasada.catch(() => {});
      const plazo = new Promise((resolver) =>
        setTimeout(() => resolver({ sigue: true }), ESPERA_AL_DIA_MS).unref(),
      );
      try {
        const hecho = await Promise.race([pasada, plazo]);
        return hecho?.sigue ? 'sigue' : 'al dia';
      } catch (fallo) {
        logger.warn({ err: fallo, userId, gestor: nombre }, 'No se pudo poner al día un gestor desde el conector');
        return fallo instanceof ConflictError ? 'sigue' : 'error';
      }
    };

    const [deZotero, deMendeley] = await Promise.all([
      traer('zotero', zotero, cuenta?.collectionKey && !cuenta.runningSince && !recien(cuenta.lastRunAt)),
      traer(
        'mendeley',
        mendeley,
        cuentaMendeley?.folderId && !cuentaMendeley.runningSince && !recien(cuentaMendeley.lastRunAt),
      ),
    ]);

    return { zotero: deZotero, mendeley: deMendeley };
  },

  /**
   * Fuentes que el tesista describe a mano, porque no tienen DOI.
   *
   * PARA QUÉ
   * --------
   * La vía de los PDF se apoya en el DOI: se lee del archivo y la ficha llega
   * del catálogo abierto. Pero una tesis de repositorio, un libro, un informe
   * de un ministerio o un artículo viejo no tienen DOI, y hasta el 11-oct-2026
   * la ventana se quedaba en «pégalo abajo» sin nada que pegar. Son justo las
   * fuentes locales que un jurado peruano espera ver citadas.
   *
   * QUÉ LLEGA
   * ---------
   * La ficha, no el archivo: el PDF sigue sin salir del equipo. El navegador
   * propone el título que el PDF declara de sí mismo (o el nombre del archivo)
   * y la persona corrige y completa.
   *
   * Entran por el mismo `aFila` que un export: misma tabla, misma identidad
   * por título cuando no hay DOI, mismo `busqueda`. Subir dos veces la misma
   * ficha la refresca, no la duplica.
   */
  async importarAMano({ userId, fuentes }) {
    const lista = Array.isArray(fuentes) ? fuentes : [];

    if (lista.length === 0) {
      throw new ValidationError('No llegó ninguna ficha que guardar.');
    }
    if (lista.length > MAXIMO_A_MANO) {
      throw new ValidationError(`Puedes guardar hasta ${MAXIMO_A_MANO} fichas de una vez.`);
    }

    const tiene = await propiasRepository.contar(userId);
    if (tiene + lista.length > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}).`,
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const vistas = new Set();
    const filas = [];
    for (const fuente of lista) {
      const fila = parser.aFila({
        title: fuente.titulo,
        // Los autores van aparte: `aFila` los espera como en un export de
        // Scopus («Hernández R., Fernández C.») y aquí llegan ya escritos para
        // citar («Hernández, R.; Fernández, C.»). Pasados por ahí, un solo
        // autor «Hernández, R.» saldría partido en dos personas.
        authors: '',
        year: fuente.anio,
        source: fuente.fuente,
        url: fuente.url,
        abstract: fuente.resumen,
        itemType: fuente.tipo === 'tesis' && fuente.grado
          ? ({ pregrado: 'bachelorThesis', maestria: 'masterThesis', doctorado: 'doctoralThesis' }[fuente.grado] ?? TIPOS_A_MANO.tesis)
          : TIPOS_A_MANO[fuente.tipo] ?? TIPOS_A_MANO.otro,
      });
      if (!fila || vistas.has(fila.sourceRef)) continue;
      vistas.add(fila.sourceRef);

      fila.authors = recortar(String(fuente.autores ?? '').replace(/\s*;\s*/g, '; '), 500) ?? '';
      fila.busqueda = normalizar(
        [fila.title, fila.authors, fila.source, fila.year, fila.abstract, fila.tags]
          .filter(Boolean)
          .join(' '),
      );
      filas.push(fila);
    }

    if (filas.length === 0) {
      throw new ValidationError('Ninguna de esas fichas trae título. Sin título no se puede citar.');
    }

    const { guardadas, repetidas } = await propiasRepository.guardarLote(userId, filas);

    logger.info(
      { userId, pedidas: lista.length, guardadas, repetidas },
      'Fuentes propias escritas a mano (sin DOI)',
    );

    return {
      pedidas: lista.length,
      guardadas,
      repetidas,
      sinResumen: filas.filter((fila) => !fila.abstract).length,
      total: tiene + guardadas,
      sinResumenEnTotal: await propiasRepository.contarSinResumen(userId),
    };
  },

  /**
   * Los resultados de SciELO con `tuya` puesto en los que ya tiene guardados.
   *
   * Por la misma identidad con la que se guardan (ver `comoFila`): el DOI, o el
   * identificador de OpenAlex si no lo hay.
   */
  async marcarLasQueTiene(userId, resultados) {
    const ref = (r) => (r.doi ? `doi:${r.doi.toLowerCase()}` : `openalex:${r.id}`).slice(0, 200);
    const tiene = new Set(await propiasRepository.cualesTiene(userId, resultados.map(ref)));
    return resultados.map((r) => ({ ...r, tuya: tiene.has(ref(r)) }));
  },

  /**
   * Lo que marcó en la pestaña de SciELO.
   *
   * Llegan identificadores de OpenAlex, no fichas: la ficha se vuelve a pedir
   * aquí para no guardar lo que el navegador diga que es un artículo. Las que
   * tienen DOI pasan además por Crossref, por lo mismo que en `importarPorDoi`:
   * los autores de OpenAlex llegan como nombre entero y en la bibliografía
   * salían con el apellido mal cortado. Las que no tienen DOI se guardan con lo
   * que da OpenAlex.
   */
  async importarDeScielo({ userId, ids }) {
    const lista = [...new Set((ids ?? []).map((id) => openalex.soloElId(String(id).trim())))].filter(
      (id) => /^W\d+$/i.test(id),
    );

    if (lista.length === 0) {
      throw new ValidationError('No marcaste ningún artículo.');
    }

    if (lista.length > MAXIMO_SCIELO) {
      throw new ValidationError(`Puedes guardar hasta ${MAXIMO_SCIELO} de una vez.`);
    }

    const tiene = await propiasRepository.contar(userId);
    if (tiene + lista.length > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}).`,
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const fichas = await openalex.porIds(lista);
    const filas = [];
    for (const ficha of fichas) {
      ficha.id = openalex.soloElId(ficha.id);
      const deCrossref = ficha.doi ? await crossref.porDoi(ficha.doi) : null;
      filas.push(comoFila(crossref.unir(ficha, deCrossref, { preferirSusAutores: true })));
    }

    if (filas.length === 0) {
      throw new ValidationError(
        'El catálogo abierto no devolvió esos artículos. Vuelve a buscar y márcalos otra vez.',
      );
    }

    const { guardadas, repetidas } = await propiasRepository.guardarLote(userId, filas);

    logger.info(
      { userId, pedidas: lista.length, guardadas, repetidas },
      'Fuentes importadas desde SciELO',
    );

    return {
      pedidas: lista.length,
      guardadas,
      repetidas,
      noEncontradas: lista.length - filas.length,
      sinResumen: filas.filter((fila) => !fila.abstract).length,
      total: tiene + guardadas,
      sinResumenEnTotal: await propiasRepository.contarSinResumen(userId),
    };
  },

  /**
   * Los resultados de una base externa con `tuya` puesto. Igual que
   * `marcarLasQueTiene`, pero lo que no tiene DOI se reconoce por
   * «<base>:<id>», que es como lo guarda `importarDeExternas`.
   */
  async marcarLasQueTieneDe(userId, base, resultados) {
    const ref = (r) => (r.doi ? `doi:${r.doi.toLowerCase()}` : `${base}:${r.id}`).slice(0, 200);
    const tiene = new Set(await propiasRepository.cualesTiene(userId, resultados.map(ref)));
    return resultados.map((r) => ({ ...r, tuya: tiene.has(ref(r)) }));
  },

  /**
   * Lo que marcó de las bases externas (Semantic Scholar, PubMed, ERIC…).
   *
   * Llegan «<base>:<id>». Como con SciELO, la ficha se vuelve a pedir a la base
   * y no se cree al navegador. Con DOI se completa con OpenAlex y Crossref, para
   * que quede igual que lo que entra por DOI; sin DOI, con lo que da la base, y
   * se reconoce después por «<base>:<id>».
   */
  async importarDeExternas({ userId, ids }) {
    const externas = require('../externas');
    const porBase = new Map();
    for (const crudo of new Set((ids ?? []).map((i) => String(i).trim()))) {
      const corte = crudo.indexOf(':');
      const base = externas.base(crudo.slice(0, corte));
      const id = crudo.slice(corte + 1);
      if (corte < 1 || !base || !id || id.length > 200) continue;
      if (!porBase.has(base)) porBase.set(base, []);
      porBase.get(base).push(id);
    }
    const pedidas = [...porBase.values()].reduce((n, l) => n + l.length, 0);

    if (pedidas === 0) throw new ValidationError('No marcaste ningún artículo.');
    if (pedidas > MAXIMO_SCIELO) {
      throw new ValidationError(`Puedes guardar hasta ${MAXIMO_SCIELO} de una vez.`);
    }

    const tiene = await propiasRepository.contar(userId);
    if (tiene + pedidas > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}).`,
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const filas = [];
    for (const [base, lista] of porBase) {
      const fichas = await base.porIds(lista).catch((error) => {
        logger.warn({ err: error, base: base.clave }, 'Una base externa no devolvió las fichas');
        return [];
      });
      for (const ficha of fichas) {
        let completa = ficha;
        if (ficha.doi) {
          const deOpenAlex = await openalex.porDoi(ficha.doi).catch(() => null);
          const deCrossref = await crossref.porDoi(ficha.doi).catch(() => null);
          // Lo de OpenAlex manda, pero un campo vacío suyo no borra el de la base.
          const mezcla = { ...ficha };
          for (const [campo, valor] of Object.entries(deOpenAlex ?? {})) {
            if (valor !== null && valor !== undefined && valor !== '') mezcla[campo] = valor;
          }
          mezcla.doi = ficha.doi;
          completa = crossref.unir(mezcla, deCrossref, { preferirSusAutores: true });
        }
        const fila = comoFila(completa);
        if (!fila.doi) fila.sourceRef = `${base.clave}:${ficha.id}`.slice(0, 200);
        filas.push(fila);
      }
    }

    if (filas.length === 0) {
      throw new ValidationError('La base no devolvió esos artículos. Vuelve a buscar y márcalos otra vez.');
    }

    const { guardadas, repetidas } = await propiasRepository.guardarLote(userId, filas);
    logger.info({ userId, pedidas, guardadas, repetidas }, 'Fuentes importadas desde bases externas');

    return {
      pedidas,
      guardadas,
      repetidas,
      noEncontradas: pedidas - filas.length,
      sinResumen: filas.filter((fila) => !fila.abstract).length,
      total: tiene + guardadas,
      sinResumenEnTotal: await propiasRepository.contarSinResumen(userId),
    };
  },

  /** Todas menos las que cita en sus capítulos. Ver `citadas`. */
  async vaciar(userId) {
    return propiasRepository.vaciar(userId, await clavesCitadas(userId));
  },

  /**
   * Corrige la ficha de UNA fuente: título, autores, año, de dónde sale y tipo.
   *
   * Pedido de un cliente (22-oct-2026): subió fuentes sin DOI, escribió mal el
   * nombre de dos y lo único que había era «Borrar todas». Se corrige la misma
   * fila, sin borrarla, para que la clave de cita no cambie (ver `citadas`).
   *
   * Lo que viene de su Zotero o su Mendeley no se corrige aquí: la próxima
   * sincronización lo dejaría como está en su gestor, y es allí donde lo cuida.
   */
  async corregir({ userId, clave, ficha }) {
    const fila = await propiasRepository.unaPorClave(userId, clave);
    if (!fila) throw new NotFoundError('Esa fuente ya no está en tu biblioteca.');
    noEsDeSuGestor(fila, 'corregir');
    // Solo las que no tienen DOI (22-oct, Benicio): las otras traen la ficha
    // del catálogo, que es mejor que cualquier corrección a mano.
    if (fila.doi) {
      throw new ConflictError(
        'Esa fuente tiene DOI y su ficha viene del catálogo: no se corrige a mano. Si está mal, bórrala.',
        ERROR_CODES.VALIDATION_ERROR,
      );
    }

    const datos = {
      title: recortar(ficha.titulo, 500) ?? fila.title,
      authors: recortar(String(ficha.autores ?? '').replace(/\s*;\s*/g, '; '), 500) ?? '',
      year: ficha.anio ?? null,
      source: recortar(ficha.fuente, 300),
      // Corregir solo el título de una tesis no debe borrar su grado.
      itemType: ficha.tipo === 'tesis' && /thesis$/i.test(fila.itemType)
        ? fila.itemType
        : TIPOS_A_MANO[ficha.tipo] ?? fila.itemType,
    };
    datos.busqueda = normalizar(
      [datos.title, datos.authors, datos.source, datos.year, fila.abstract, fila.tags]
        .filter(Boolean)
        .join(' '),
    );

    // Sin DOI, la identidad es el título (ver `parser.aFila`): si no se
    // recalcula, volver a subir la ficha corregida la duplicaría.
    if (String(fila.sourceRef ?? '').startsWith('titulo:')) {
      const nueva = parser.aFila({ title: datos.title }).sourceRef;
      if (nueva !== fila.sourceRef) {
        if (await propiasRepository.otraConEsaIdentidad(userId, nueva, fila.id)) {
          throw new ConflictError(
            'Ya tienes otra fuente con ese título. Si es la misma, borra esta.',
            ERROR_CODES.VALIDATION_ERROR,
          );
        }
        datos.sourceRef = nueva;
      }
    }

    await propiasRepository.corregir(fila.id, datos);
    logger.info({ userId, clave }, 'Fuente propia corregida a mano');
    return { clave };
  },

  /** Borra UNA fuente, salvo que la cite en sus capítulos. Ver `vaciar`. */
  async borrarUna({ userId, clave }) {
    const fila = await propiasRepository.unaPorClave(userId, clave);
    if (!fila) throw new NotFoundError('Esa fuente ya no está en tu biblioteca.');
    noEsDeSuGestor(fila, 'borrar');

    if ((await clavesCitadas(userId)).includes(clave)) {
      throw new ConflictError(
        'Esa fuente la citas en tus capítulos: si la borras, la cita queda rota en tu Word. ' +
          'Quítala primero del texto, o corrígela en vez de borrarla.',
        ERROR_CODES.VALIDATION_ERROR,
      );
    }

    await propiasRepository.borrarUna(userId, fila.id);
    logger.info({ userId, clave }, 'Fuente propia borrada');
    return { clave };
  },

  /**
   * Lee el archivo y guarda lo que trae.
   *
   * Se guarda directamente, sin un paso de confirmación previo. Es seguro
   * porque una importación solo SUMA: no pisa el fondo de la casa, no borra
   * nada de lo que ya tenía y repetir el mismo archivo refresca las fichas en
   * vez de duplicarlas. El deshacer, para quien suba el archivo equivocado, es
   * vaciar la biblioteca; pedirle además que confirme cientos de fichas que no
   * puede revisar de una en una sería un trámite, no una salvaguarda.
   *
   * Lo que sí se devuelve es la cuenta de lo que pasó —cuántas nuevas, cuántas
   * ya tenía, cuántas se descartaron— porque un import que no dice nada deja al
   * comprador sin saber si funcionó.
   */
  async importar({ userId, buffer }) {
    /**
     * Un tipo que no sabemos leer no llega como archivo vacío: no llega.
     *
     * `express.raw` solo construye el Buffer si el `Content-Type` está en la
     * lista; con cualquier otro deja `req.body` como un objeto normal y aquí no
     * hay nada que mirar. El caso real es el PDF —quien tiene una carpeta de
     * artículos prueba a soltar uno, que es lo razonable— y decirle «el archivo
     * llegó vacío» le hace pensar que su PDF está roto.
     */
    if (!Buffer.isBuffer(buffer)) {
      throw new ValidationError(
        'Ese tipo de archivo todavía no lo leemos. Aquí van los EXPORTS de la base de datos ' +
          '—CSV, RIS, BibTeX o TXT—, no los PDF de los artículos: en Scopus es el botón «Export», ' +
          'no «Download».',
      );
    }

    if (buffer.length === 0) {
      throw new ValidationError('El archivo llegó vacío.');
    }

    const { formato, filas, leidas, descartadas } = parser.leer(buffer);

    if (filas.length === 0) {
      throw new ValidationError(
        'No encontramos ninguna fuente en ese archivo. Exporta desde Scopus en CSV, RIS, ' +
          'BibTeX o texto plano (TXT), y asegúrate de marcar al menos el título, los autores y ' +
          'el año.',
      );
    }

    // El tope se comprueba contra lo que YA tiene, no contra el archivo: quien
    // sube tres exports de doscientas se acerca igual que quien sube uno de
    // seiscientas.
    const tiene = await propiasRepository.contar(userId);
    if (tiene + filas.length > propiasRepository.TOPE_POR_USUARIO) {
      throw new AppError(
        `Tu biblioteca admite ${propiasRepository.TOPE_POR_USUARIO} fuentes y con esas pasarías ` +
          `de ahí (tienes ${tiene}). Sube una selección más ajustada a tu tema, o vacíala y ` +
          'vuelve a empezar.',
        { statusCode: 409, code: ERROR_CODES.VALIDATION_ERROR },
      );
    }

    const { guardadas, repetidas } = await propiasRepository.guardarLote(userId, filas);

    /**
     * Cuántas del archivo venían sin resumen.
     *
     * Es el único error que este flujo permite cometer SIN ENTERARSE. En la
     * ventana de Export de Scopus, «Abstract & keywords» no viene marcado: si no
     * se marca, el CSV llega con la cita completa y sin una línea de contenido.
     * El import entonces funciona —guarda, cuenta, dice que fue bien— y lo único
     * que falla es la búsqueda, semanas después, cuando el tesista no entiende
     * por qué no aparece nada de lo que subió.
     *
     * Todo lo demás de esta pantalla falla de frente: un archivo que no se
     * entiende se rechaza, uno equivocado se ve. Esto no, así que se cuenta y se
     * dice.
     */
    const sinResumenEnElArchivo = filas.filter((fila) => !fila.abstract).length;

    logger.info(
      { userId, formato, leidas, guardadas, repetidas, descartadas, sinResumenEnElArchivo },
      'Fuentes propias importadas desde un export bibliográfico',
    );

    return {
      formato,
      /** Fichas que traía el archivo, antes de descartar nada. */
      leidas,
      /** Fuentes nuevas de verdad. */
      guardadas,
      /** Ya las tenía: se refrescó la ficha, no se duplicó. */
      repetidas,
      /** Filas sin título utilizable. Casi siempre, relleno del export. */
      descartadas,
      /** De este archivo, cuántas llegaron sin resumen. Ver la nota de arriba. */
      sinResumen: sinResumenEnElArchivo,
      total: tiene + guardadas,
      /**
       * Y cuántas hay así en TODA su biblioteca.
       *
       * Va aparte del número del archivo porque la corrección es distinta: si
       * este vino mal pero el resto está bien, se vuelve a exportar ese; si toda
       * la biblioteca está sin resúmenes, se rehace entera. Con un solo número
       * no se puede saber cuál de las dos.
       */
      sinResumenEnTotal: await propiasRepository.contarSinResumen(userId),
    };
  },
};

module.exports = propiasService;
