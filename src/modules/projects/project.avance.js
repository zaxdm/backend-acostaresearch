'use strict';

/**
 * El avance que sube el tesista: su Word, repartido entre las fases del método.
 *
 * EL PROBLEMA QUE RESUELVE
 * ------------------------
 * Quien llega con media tesis escrita por fuera veía su panel con todas las
 * fases «Sin empezar», y Claude le preguntaba el tema como si no hubiera nada.
 * Subiendo su Word, cada capítulo que se reconoce pasa a su fase: su texto se
 * guarda como el de ese capítulo —Claude lo lee con `ver_capitulo` y sigue
 * desde ahí— y la fase queda «En curso».
 *
 * CÓMO SE RECONOCE UN CAPÍTULO
 * ----------------------------
 * Por su título. Cuenta como título un párrafo con estilo «Título 1», o uno
 * corto sin estilo que empieza por «Capítulo II» o que es entero un nombre de
 * capítulo en mayúsculas («MARCO TEÓRICO», «III. METODOLOGÍA»). Los subtítulos
 * con estilo «Título 2» o menos no parten nada: quedan dentro del capítulo como
 * «## …». Primero se mira el esquema de su facultad, si lo tiene; después los
 * nombres de siempre; y en la tesis, sin nombre, el número del capítulo.
 *
 * Lo que no se reconoce —portada, dedicatoria, índice, resumen, referencias,
 * anexos— no va a ninguna fase. Las tablas tampoco: en texto plano se
 * desarman, y el capítulo sale mejor sin ellas que con sus celdas en fila.
 *
 * NO PISA LO QUE ESCRIBIÓ CLAUDE
 * ------------------------------
 * Eso lo decide `avance.service`, no este módulo, que solo reparte.
 */

/** Minúsculas, sin tildes y con los espacios juntos: «Marco  Teórico» → «marco teorico». */
function normalizar(texto) {
  return String(texto ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const palabras = (texto) => (String(texto).trim() === '' ? 0 : String(texto).trim().split(/\s+/).length);

/** «Capítulo II:», «CAPITULO 2 -», «Cap. IV». Devuelve el número, o null. */
const CAPITULO = /^cap(?:itulo|\.)\s*([ivxl]+|\d+)\b[\s.:\-–—]*/;

/** «III. », «2) », «IV - » al principio. No «2.1 », que es un subtítulo. */
const NUMERACION = /^(?:[ivxl]+|\d+)(?![.\d]*\d)[.)\-–—:]?\s+/i;

const ROMANOS = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };

/**
 * Los nombres de capítulo que se reconocen, y a qué fase van.
 *
 * `fases` son patrones sobre el CÓDIGO de la fase, en orden de preferencia: la
 * misma regla sirve para la tesis, el artículo, la revisión, el informe y el TSP,
 * y se queda la primera fase que exista en su catálogo. `null` = no es de ninguna
 * fase, y lo que venga debajo tampoco, hasta el título siguiente.
 *
 * El orden importa: «Resultados y discusión» es de resultados, y «Referencias»
 * se mira antes que nada para que ningún capítulo se lleve la bibliografía.
 */
const REGLAS = [
  { titulo: /^(referencias|bibliografia|fuentes consultadas|anexos?|apendices?)\b/, fases: null },
  // El resumen de un informe es una sección aparte suya; en los demás, la regla de debajo lo deja fuera.
  { titulo: /^resumen\b/, fases: [/^informe-resumen$/] },
  { titulo: /^(resumen|abstract|dedicatoria|agradecimiento|indice|presentacion|portada)/, fases: null },
  /*
   * Los aspectos administrativos del proyecto. Van antes que todo lo demás
   * porque en el proyecto suelen ser el «CAPÍTULO IV», y sin regla caían en
   * Resultados por el número. Si el catálogo no tiene la fase, la regla de
   * debajo los deja fuera: un presupuesto no es el capítulo de nadie.
   */
  {
    titulo: /^(aspectos administrativos|administracion del (proyecto|estudio)|recursos y presupuesto|presupuesto y cronograma)\b/,
    fases: [/^aspectos-administrativos$/],
  },
  { titulo: /^(aspectos administrativos|administracion del (proyecto|estudio))\b/, fases: null },
  /*
   * El capítulo propio del TSP. Va antes que «resultado» y «metodología»:
   * «Descripción de la experiencia» no es ninguno de los dos, y «Metodología
   * aplicada en la experiencia» es parte de este capítulo, no de un método de
   * investigación que el TSP no tiene.
   */
  {
    titulo: /descripcion de la experiencia|experiencia profesional|desarrollo de la experiencia|actividades (desarrolladas|realizadas)|metodologia (aplicada|de trabajo)/,
    fases: [/^tsp-fase3-experiencia$/],
  },
  {
    titulo: /resultado/,
    fases: [
      /^analisis-datos-rstudio$/,
      /^analisis-cualitativo$/,
      /^articulo-fase5-resultados$/,
      /^revision-fase5-resultados$/,
      /^informe-fase3/,
      /^tsp-fase4-resultados$/,
    ],
  },
  { titulo: /discusion/, fases: [/(^|-)discusion$/] },
  { titulo: /conclusion|recomendacion/, fases: [/conclusiones-abstract$/, /^informe-fase4/, /^tsp-fase5-conclusiones$/] },
  { titulo: /metodolog|metodo|materiales y/, fases: [/^metodologia$/, /^articulo-fase4-metodos$/, /^revision-fase4-metodos$/] },
  {
    titulo: /marco teorico|marco conceptual|marco referencial|antecedentes|bases teoricas|revision de (la )?literatura|estado del arte|fundamentacion/,
    fases: [/^marco-teorico$/, /^articulo-fase3-revision-literatura$/, /^informe-fase2-desarrollo$/, /^tsp-fase2-marco-teorico$/],
  },
  {
    titulo: /introduccion|planteamiento|el problema|problema de investigacion|realidad problematica|objetivos/,
    fases: [
      /^problema-y-objetivos$/,
      /^articulo-fase2-introduccion$/,
      /^revision-fase2-introduccion$/,
      /^informe-introduccion$/,
      /^informe-fase2-desarrollo$/,
      /^tsp-fase1-introduccion$/,
    ],
  },
  // Cómo titulan algunas guías de TSP su primer capítulo. Solo para el TSP.
  { titulo: /aspectos generales|generalidades de la empresa|descripcion de la empresa/, fases: [/^tsp-fase1-introduccion$/] },
  { titulo: /desarrollo/, fases: [/^informe-fase2-desarrollo$/] },
];

/**
 * En la tesis, el capítulo sin nombre se reconoce por su número: así los ordena
 * el método. El TSP numera cinco y a su manera; como sus claves no están en el
 * catálogo de una tesis ni al revés, cada número prueba las dos.
 */
const POR_NUMERO_EN_TESIS = {
  1: [/^problema-y-objetivos$/, /^tsp-fase1-introduccion$/],
  2: [/^marco-teorico$/, /^tsp-fase2-marco-teorico$/],
  3: [/^metodologia$/, /^tsp-fase3-experiencia$/],
  4: [/^analisis-datos-rstudio$/, /^tsp-fase4-resultados$/],
  5: [/(^|-)discusion$/, /^tsp-fase5-conclusiones$/],
  6: [/conclusiones-abstract$/],
};

/**
 * El informe no tiene capítulos con nombre fijo: entre la introducción y las
 * conclusiones van los apartados que pidió el docente («2. Situación actual»,
 * «5. CAB y ECAB»). Un «Título 1» que no se reconoce es uno de esos, y va al
 * Desarrollo con su título como subtítulo; sin esto se quedaban fuera y el
 * panel decía que no había nada escrito. Salvo lo que no es contenido.
 */
const DESARROLLO_DEL_INFORME = /^informe-fase2-desarrollo$/;
const NO_ES_CONTENIDO = /^(caratula|contenidos?|tabla de contenidos?|lista de (tablas|figuras))$/;

/** La primera fase del catálogo que casa con alguno de los patrones, en su orden. */
function primeraFase(patrones, codigos) {
  for (const patron of patrones) {
    const code = codigos.find((c) => patron.test(c));
    if (code) return code;
  }
  return null;
}

/**
 * A qué fase va un título. Devuelve el código, `null` si es de algo que no es
 * fase (referencias, resumen…) o `undefined` si no se reconoce.
 */
function faseDelTitulo(titulo, { codigos, esquema, tipo }) {
  const limpio = normalizar(titulo);
  const numero = CAPITULO.exec(limpio)?.[1];
  const nombre = limpio.replace(CAPITULO, '').replace(NUMERACION, '').replace(/[.:]+$/, '').trim();

  // El esquema de su facultad manda: son sus capítulos con sus nombres.
  if (nombre && Array.isArray(esquema)) {
    for (const capitulo of esquema) {
      const suyo = normalizar(capitulo.titulo).replace(CAPITULO, '').replace(NUMERACION, '').trim();
      const fase = (capitulo.de ?? []).find((c) => codigos.includes(c));
      if (suyo && fase && nombre.length >= 4 && (suyo === nombre || nombre.startsWith(suyo) || suyo.startsWith(nombre))) return fase;
    }
  }

  if (nombre) {
    for (const regla of REGLAS) {
      if (!regla.titulo.test(nombre)) continue;
      if (regla.fases === null) return null;
      const fase = primeraFase(regla.fases, codigos);
      if (fase) return fase;
    }
  }

  if (numero && tipo === 'tesis') {
    const n = ROMANOS[numero] ?? Number(numero);
    const patrones = POR_NUMERO_EN_TESIS[n];
    if (patrones) return primeraFase(patrones, codigos) ?? undefined;
  }

  return undefined;
}

/**
 * ¿Es este párrafo el título de un capítulo?
 *
 * Con estilo «Título 1», siempre que sea corto. Sin estilo, solo si empieza por
 * «Capítulo» o si es un nombre de capítulo corto y en mayúsculas: un párrafo
 * normal que empieza por «Objetivos» no puede partir el capítulo en dos.
 */
function esTituloDeCapitulo(parrafo) {
  if (parrafo.enTabla) return false;
  const texto = parrafo.texto.trim();
  if (palabras(texto) > 14) return false;
  if (parrafo.nivel === 1) return true;
  if (parrafo.nivel) return false;

  const limpio = normalizar(texto);
  if (CAPITULO.test(limpio)) return true;
  const sinNumero = texto.replace(NUMERACION, '').trim();
  const enMayusculas = sinNumero === sinNumero.toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(sinNumero);
  return enMayusculas && palabras(sinNumero) <= 6 && !/[.;]$/.test(sinNumero);
}

/** Un párrafo dentro del capítulo, en el Markdown de los capítulos guardados. */
function comoMarkdown(parrafo, bajar = 0) {
  const texto = parrafo.texto.trim();
  if (parrafo.nivel && parrafo.nivel >= 2) return `${'#'.repeat(Math.min(parrafo.nivel + bajar, 4))} ${texto}`;
  return texto;
}

/** «…», «......», «______»: el hueco que deja una plantilla para escribir. */
const HUECO_DE_PLANTILLA = /^[.…·_\-–—\s]*[.…_]{2,}[.…·_\-–—\s]*$|^\s*…+\s*$/;
/** Con menos palabras que esto, aparte de títulos y huecos, no hay nada escrito. */
const MINIMO_ESCRITO = 40;

/**
 * ¿Es este capítulo la plantilla de su facultad, sin escribir?
 *
 * «3.1. Tipo de estudio», «……», «3.2. Diseño», «……»: se guardaba como si fuera
 * su Metodología y salía así en el Word (30-nov-2026). Tienen que ser dos huecos
 * o más y casi nada escrito aparte de los títulos; un capítulo corto de verdad
 * no tiene huecos.
 */
function soloPlantilla(texto) {
  const lineas = String(texto).split('\n').map((l) => l.trim()).filter(Boolean);
  if (lineas.filter((l) => HUECO_DE_PLANTILLA.test(l)).length < 2) return false;
  const escritas = lineas
    .filter((l) => !HUECO_DE_PLANTILLA.test(l))
    // Un título numerado es corto y no acaba en punto: «1. La población fue de 120 alumnos.» es texto.
    .filter((l) => !/^#{1,4}\s/.test(l))
    .filter((l) => !(/^\d+(?:\.\d+)*\.?\s+\S/.test(l) && palabras(l) <= 14 && !/[.;]$/.test(l)));
  return palabras(escritas.join(' ')) < MINIMO_ESCRITO;
}

/**
 * Reparte los párrafos del Word (los de `project.documento.leer`) entre las fases.
 *
 * Devuelve `{ porFase: Map<código, texto>, sinUbicar }`: el texto de cada fase
 * reconocida, en el orden del Word —dos capítulos que caen en la misma fase se
 * juntan—, y cuántas palabras quedaron fuera por no estar bajo ningún título
 * reconocido.
 */
function repartir(parrafos, { catalogo = [], esquema = null, tipo = 'tesis' } = {}) {
  const codigos = catalogo.map((s) => s.code);
  const contexto = { codigos, esquema, tipo };
  const porFase = new Map();
  let actual = null;
  let sinUbicar = 0;
  // Bajo un apartado del informe que va con su título al Desarrollo, sus «Título 2» son «###».
  let bajar = 0;

  const anadir = (fase, linea) => {
    const previo = porFase.get(fase);
    porFase.set(fase, previo ? `${previo}\n\n${linea}` : linea);
  };

  for (let i = 0; i < parrafos.length; i += 1) {
    const parrafo = parrafos[i];

    if (esTituloDeCapitulo(parrafo)) {
      let titulo = parrafo.texto.trim();
      let fase = faseDelTitulo(parrafo.texto, contexto);
      // «CAPÍTULO II» en una línea y «MARCO TEÓRICO» en la siguiente.
      const siguiente = parrafos[i + 1];
      if (fase === undefined && siguiente && !siguiente.enTabla && palabras(siguiente.texto) <= 8) {
        const junto = faseDelTitulo(`${parrafo.texto} ${siguiente.texto}`, contexto);
        if (junto !== undefined) {
          fase = junto;
          titulo = `${titulo} ${siguiente.texto.trim()}`;
          i += 1;
        }
      }
      const nombre = normalizar(titulo).replace(CAPITULO, '').replace(NUMERACION, '').trim();
      if (fase === undefined && parrafo.nivel === 1 && tipo === 'informe' && !NO_ES_CONTENIDO.test(nombre)) {
        fase = primeraFase([DESARROLLO_DEL_INFORME], codigos) ?? undefined;
      }
      // Un «Título 1» que no es de nada (Dedicatoria, Índice) corta el capítulo
      // anterior; uno sin estilo que no se reconoce es solo texto en mayúsculas.
      if (fase !== undefined || parrafo.nivel === 1) {
        actual = fase ?? null;
        bajar = 0;
        // En el informe, cada apartado del Desarrollo conserva su título: el Word solo pone «Desarrollo».
        if (actual && tipo === 'informe' && DESARROLLO_DEL_INFORME.test(actual) && nombre !== 'desarrollo') {
          anadir(actual, `## ${titulo}`);
          bajar = 1;
        }
        continue;
      }
    }

    if (parrafo.referencias) {
      actual = null;
      continue;
    }
    if (parrafo.enTabla) continue;

    if (!actual) {
      sinUbicar += palabras(parrafo.texto);
      continue;
    }
    anadir(actual, comoMarkdown(parrafo, bajar));
  }

  for (const [fase, texto] of porFase) {
    if (soloPlantilla(texto)) porFase.delete(fase);
  }

  return { porFase, sinUbicar };
}

/**
 * Todo el Word como texto de UNA fase (28-oct): «Reemplazar» un capítulo desde
 * el panel. No hace falta que traiga su título; si lo trae al principio
 * («CAPÍTULO III» y «METODOLOGÍA» en dos líneas, o en una), se quita, porque el
 * Word del método ya lo pone. Las referencias y las tablas se quedan fuera,
 * como al repartir.
 */
function comoUnCapitulo(parrafos) {
  const lineas = [];
  let alPrincipio = true;
  for (const parrafo of parrafos) {
    if (parrafo.referencias || parrafo.enTabla) continue;
    if (!parrafo.texto.trim()) continue;
    if (alPrincipio && esTituloDeCapitulo(parrafo)) continue;
    alPrincipio = false;
    lineas.push(comoMarkdown(parrafo));
  }
  return lineas.join('\n\n');
}

module.exports = { repartir, comoUnCapitulo, faseDelTitulo, esTituloDeCapitulo, normalizar };
