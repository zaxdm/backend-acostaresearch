'use strict';

const logger = require('../../config/logger');

/**
 * La ficha de un LIBRO a partir de su ISBN.
 *
 * PARA QUÉ
 * --------
 * Los libros casi nunca tienen DOI, y `anadir_a_mis_fuentes` solo aceptaba DOI.
 * En la fase de metodología eso obligaba al tesista a meter Hernández-Sampieri
 * o Ñaupas en su Zotero, pulsar «Actualizar ahora» en la web y volver: a uno
 * le pidieron además los PDF de los libros, que no hacen falta para citar
 * (6-dic-2026). Con esto el asistente los guarda en la conversación.
 *
 * DE DÓNDE SALE LA FICHA
 * ----------------------
 * 1. De `CLASICOS`: las obras de metodología que el método cita en todas las
 *    tesis, con la ficha revisada a mano. Van aquí porque el catálogo abierto
 *    las tiene cojas: Bernal llega sin autor y Hernández-Sampieri solo con
 *    Mendoza (probado contra Open Library el 6-dic-2026), y esa ficha acaba en
 *    la bibliografía del Word.
 * 2. De Open Library para cualquier otro ISBN. Sin clave y sin cuenta. Si el
 *    catálogo no trae autor, NO se guarda: un libro sin autor no se cita en
 *    APA, y rellenarlo de memoria es justo lo que este producto evita.
 */

const BASE = 'https://openlibrary.org/api/books';
// Open Library tarda: 7 a 9 segundos por ISBN medidos el 6-dic-2026 desde Perú;
// desde el VPS, 5 consultas dieron 2,9 s, 17,3 s, 1,8 s, sin respuesta en 20 s y
// 6,9 s. Con 8 se cortaban casi todas; con 15 se perdía la de 17 s.
const TIEMPO_LIMITE_MS = 20_000;
// Un fallo antes de esto es un corte, no una espera agotada: se reintenta.
const CORTE_RAPIDO_MS = 5_000;

/** ISBN-13 → ficha revisada. Los datos de la lista de la skill de metodología. */
const CLASICOS = {
  '9781456260965': {
    title: 'Metodología de la investigación: Las rutas cuantitativa, cualitativa y mixta',
    authors: 'Hernández-Sampieri, R.; Mendoza, C. P.',
    year: 2018,
    source: 'McGraw Hill Education',
  },
  '9798656825252': {
    title:
      'Metodología de la investigación científica: Para las ciencias de la salud y las ciencias sociales',
    authors: 'Supo, J.; Zacarías, H.',
    year: 2020,
    source: null,
  },
  '9789586991285': {
    title: 'Metodología de la investigación: Administración, economía, humanidades y ciencias sociales',
    authors: 'Bernal, C. A.',
    year: 2010,
    source: 'Pearson Educación',
  },
  '9789587628760': {
    title: 'Metodología de la investigación cuantitativa-cualitativa y redacción de la tesis',
    authors: 'Ñaupas, H.; Valdivia, M. R.; Palacios, J. J.; Romero, H. E.',
    year: 2018,
    source: 'Ediciones de la U',
  },
  '9781506386706': {
    title: 'Research design: Qualitative, quantitative, and mixed methods approaches',
    authors: 'Creswell, J. W.; Creswell, J. D.',
    year: 2018,
    source: 'SAGE',
  },
  '9780471162407': {
    title: 'Sampling techniques',
    authors: 'Cochran, W. G.',
    year: 1977,
    source: 'Wiley',
  },
};

/** El dígito de control de un ISBN-13 a partir de sus doce primeros. */
function controlDe13(doce) {
  const suma = [...doce].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return String((10 - (suma % 10)) % 10);
}

/**
 * «978-958-699-128-5», «958699128X» o «ISBN 978…» → ISBN-13 sin guiones, o nulo.
 *
 * Se comprueba el dígito de control: un ISBN copiado con un número cambiado
 * daría la ficha de otro libro, y eso es peor que no dar ninguna.
 */
function limpiarIsbn(crudo) {
  const texto = String(crudo ?? '')
    .replace(/^\s*isbn(-1[03])?:?\s*/i, '')
    .replace(/[\s-]/g, '')
    .toUpperCase();

  if (/^\d{13}$/.test(texto)) {
    return controlDe13(texto.slice(0, 12)) === texto[12] ? texto : null;
  }

  if (/^\d{9}[\dX]$/.test(texto)) {
    const suma = [...texto].reduce((acc, c, i) => acc + (c === 'X' ? 10 : Number(c)) * (10 - i), 0);
    if (suma % 11 !== 0) return null;
    const doce = `978${texto.slice(0, 9)}`;
    return doce + controlDe13(doce);
  }

  return null;
}

/**
 * Un nombre de Open Library a «Apellido, I.», o varios separados por «; ».
 *
 * ES UNA APROXIMACIÓN, y por eso estas fichas se le enseñan al tesista para que
 * las confirme (ver el conector). Open Library mezcla formas: «Mendoza,
 * Christian P.», «John W. Creswell», y hasta dos personas en un solo nombre
 * («Roberto Hernández Sampieri, Carlos Fernández»). Y con dos apellidos no hay
 * regla segura: «Humberto Ñaupas Paitán» lleva dos, «Juan Carlos Pérez», uno.
 * Se toman dos apellidos cuando hay tres palabras o más, salvo que la penúltima
 * sea una inicial («John W. Creswell»).
 */
function autorDeOpenLibrary(nombre) {
  const limpio = String(nombre ?? '').replace(/\s+/g, ' ').trim();
  if (!limpio) return '';

  const trozos = limpio.split(',').map((p) => p.trim()).filter(Boolean);
  // «Apellido, Nombre»: lo de antes de la coma es corto.
  if (trozos.length === 2 && trozos[0].split(' ').length <= 2) {
    return `${trozos[0]}, ${trozos[1].charAt(0)}.`;
  }
  // Varias personas en un nombre: cada una por su lado.
  if (trozos.length > 1) return trozos.map(autorDeOpenLibrary).join('; ');

  const partes = limpio.split(' ');
  if (partes.length === 1) return partes[0];
  const esInicial = (p) => /^[A-ZÁÉÍÓÚÑ]\.?$/.test(p);
  const dosApellidos = partes.length >= 3 && !esInicial(partes[partes.length - 2]);
  const apellidos = partes.splice(dosApellidos ? -2 : -1).join(' ');
  return `${apellidos}, ${partes.map((p) => `${p.charAt(0)}.`).join(' ')}`;
}

/**
 * Una consulta a Open Library, con UN reintento si cortó la conexión enseguida.
 *
 * Desde Perú, Open Library corta a ratos la conexión (ECONNRESET) o no llega a
 * conectar: de tres consultas seguidas al mismo ISBN contestaba una (6-dic-2026).
 * Un corte rápido se reintenta; una espera agotada no, porque ya costó 15 s.
 * Devuelve la respuesta o nulo si no la hubo.
 */
async function pedirAlCatalogo(url, isbn) {
  for (let intento = 1; intento <= 2; intento += 1) {
    const inicio = Date.now();
    try {
      return await fetch(url, {
        signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
        headers: { 'User-Agent': 'AcostaResearch/1.0' },
      });
    } catch (error) {
      logger.warn({ err: error, isbn, intento }, 'Open Library no respondió');
      if (Date.now() - inicio > CORTE_RAPIDO_MS) return null;
      await new Promise((resolver) => setTimeout(resolver, 1_000));
    }
  }
  return null;
}

/**
 * La ficha de un ISBN, o `{ isbn, motivo }` si no se puede guardar.
 *
 * `motivo` es 'invalido' (no es un ISBN), 'desconocido' (el catálogo no lo
 * tiene), 'sinAutor' (lo tiene, pero sin autor) o 'sinRespuesta' (el catálogo
 * no contestó, o no se le preguntó porque `consultarCatalogo` es falso). Se
 * distinguen para poder decirle al tesista qué hacer con cada uno: lo que no
 * contestó se reintenta, lo que no existe no.
 */
async function porIsbn(crudo, { consultarCatalogo = true } = {}) {
  const isbn = limpiarIsbn(crudo);
  if (!isbn) return { isbn: String(crudo ?? '').trim(), motivo: 'invalido' };

  const clasico = CLASICOS[isbn];
  if (clasico) return { isbn, ficha: { ...clasico, isbn, itemType: 'book' } };

  if (!consultarCatalogo) return { isbn, motivo: 'sinRespuesta' };

  const url = new URL(BASE);
  url.searchParams.set('bibkeys', `ISBN:${isbn}`);
  url.searchParams.set('format', 'json');
  url.searchParams.set('jscmd', 'data');

  const res = await pedirAlCatalogo(url, isbn);
  if (!res) return { isbn, motivo: 'sinRespuesta' };
  if (!res.ok) {
    logger.warn({ estado: res.status, isbn }, 'Open Library rechazó la consulta por ISBN');
    return { isbn, motivo: res.status === 429 || res.status >= 500 ? 'sinRespuesta' : 'desconocido' };
  }

  const cuerpo = await res.json().catch(() => null);
  const libro = cuerpo?.[`ISBN:${isbn}`];
  if (!libro?.title) return { isbn, motivo: 'desconocido' };

  const autores = (libro.authors ?? []).map((a) => autorDeOpenLibrary(a.name)).filter(Boolean);
  if (autores.length === 0) return { isbn, motivo: 'sinAutor', titulo: libro.title };

  const anio = Number(String(libro.publish_date ?? '').match(/\b(1[5-9]\d\d|20\d\d)\b/)?.[1]) || null;

  return {
    isbn,
    ficha: {
      title: libro.subtitle ? `${libro.title}: ${libro.subtitle}` : libro.title,
      authors: autores.join('; '),
      year: anio,
      source: libro.publishers?.[0]?.name?.trim() || null,
      url: libro.url ?? null,
      isbn,
      itemType: 'book',
    },
    delCatalogo: true,
  };
}

module.exports = { porIsbn, limpiarIsbn, autorDeOpenLibrary, CLASICOS };
