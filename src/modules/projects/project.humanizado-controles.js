'use strict';

/**
 * Lo que el servidor revisa de cada párrafo humanizado, para que el Claude del
 * tesista no tenga que hacerlo en el chat.
 *
 * La skill del humanizador pedía a Claude una ficha por párrafo y correr tres
 * scripts de Python: en un capítulo de cien párrafos eso era la mitad de los
 * tokens de la sesión. Lo que se puede contar se cuenta aquí, y a Claude le
 * llega en una línea por párrafo.
 *
 * NADA DE ESTO RECHAZA: son avisos. Partir un párrafo en dos deja todas sus
 * oraciones iguales y es correcto, y una palabra de la lista puede ser la que
 * el autor usa de verdad. Lo que cambia datos lo rechaza `comprobarReescritura`.
 *
 * De dónde salen las listas: de un capítulo de Derecho que Turnitin marcó al
 * 86 %, humanizado a mano el 28-sep-2026. Lo marcado tenía ese vocabulario, y
 * al reescribirlo por tandas aparecieron los conectores de la segunda lista
 * repetidos de una tanda a otra.
 */

/** Vocabulario de modelo que en una tesis en español delata más que ayuda. */
const VOCABULARIO = [
  'dogmátic*', 'estriba', 'imperios*', 'cimientos', 'catalizador', 'medular', 'compele',
  'hermenéutic*', 'erigir', 'se erige', 'correlato', 'sumamente', 'resulta indispensable',
  'el verdadero desafío', 'el verdadero reto', 'en estrecha', 'encara la exigencia', 'emerge',
  'se impone el desafío', 'juega un papel', 'pilar fundamental', 'cabe destacar', 'es importante mencionar',
  'en este sentido', 'en tal sentido', 'no obstante', 'constituye un', 'en aras de', 'crucial', 'robusto',
  'holístic*', 'sinergia', 'un amplio abanico', 'en definitiva', 'en suma',
];

/**
 * Enlaces que, uno a uno, están bien y juntos se vuelven tic. El límite se
 * cuenta sobre todo lo humanizado del documento: una vez por cada 2500
 * palabras, y al menos dos.
 */
const MULETILLAS = [
  'vale decir que', 'por lo que', 'es así que', 'por eso', 'por ello', ', entonces,', 'ante ello',
  'pese a ello', 'de ahí que', 'asimismo', 'del mismo modo', 'de igual forma', 'finalmente',
  'tiene que', 'no es', 'sino', 'el reto', 'el desafío', 'en conjunto', 'de manera similar',
  'por su parte', 'en contraste',
];

const ABREVIATURA = /\b(et al|p|pp|vol|núm|n\.°|N|Dr|Dra|Sr|Sra|Ed|eds|art|arts|inc|[A-Z])\.(?=\s)/g;

/** Las oraciones de un párrafo, sin cortar en «et al.» ni en «N.°». */
function oraciones(texto) {
  return String(texto)
    .replace(/^\s*\d+\.\s+/, '')
    .replace(ABREVIATURA, (m) => m.replace('.', '\u0000'))
    .split(/(?<=[.!?])\s+/)
    .map((o) => o.replace(/\u0000/g, '.').trim())
    .filter(Boolean);
}

const esqueleto = (texto) => String(texto).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** «tabla 1», «figura 3», «anexo 2»: a qué se remite el texto. */
const REMISION = /\b(?:tabla|figura|gráfico|cuadro|anexo|apéndice)\s+\d+/giu;

/**
 * «En la tabla 1 se observaron los resultados.»: una remisión corta está bien
 * como está, y obligar a cambiarla daba «Se vio los resultados» (cliente,
 * 14-oct-2026). No cuenta como oración que había que cambiar.
 */
const esRemisionCorta = (o) => o.search(REMISION) >= 0 && o.split(/\s+/).length <= 15;

/**
 * Pasiva refleja con el verbo en singular delante de un sujeto en plural: «se
 * vio los resultados», «se observa las diferencias». Sale al cambiar el verbo
 * de «se observaron los resultados» sin mirar la concordancia.
 */
const SE_SINGULAR_CON_PLURAL = /(?<![\p{L}])se\s+([a-záéíóúñ]+[aeioáéíóú])\s+(los|las)(?![\p{L}])/giu;

/**
 * Las oraciones del original que tocan algún tramo [desde, hasta]: las que el
 * tesista resaltó para reescribir. Sin tramos, todas.
 */
function oracionesACambiar(original, tramos) {
  const todas = oraciones(original).filter((o) => !esRemisionCorta(o));
  if (!tramos) return todas;
  let desde = 0;
  return todas.filter((o) => {
    const inicio = String(original).indexOf(o, desde);
    if (inicio < 0) return true;
    const fin = inicio + o.length;
    desde = fin;
    return tramos.some(([a, b]) => a < fin && b > inicio);
  });
}

/**
 * Cuántas oraciones del texto nuevo son las mismas del original, letra por
 * letra. Con `tramos`, solo cuentan las que había que cambiar.
 */
function identicas(original, nuevo, tramos = null) {
  const antes = new Set(oracionesACambiar(original, tramos).map(esqueleto));
  const despues = oraciones(nuevo);
  return { iguales: despues.filter((o) => antes.has(esqueleto(o))).length, total: despues.length };
}

/** Veces que sale la frase como palabra entera; con «*» al final, como comienzo de palabra. */
const cuantas = (texto, patron) => {
  const prefijo = patron.endsWith('*');
  const frase = prefijo ? patron.slice(0, -1) : patron;
  const t = ` ${String(texto).toLowerCase()} `;
  let n = 0;
  let i = t.indexOf(frase);
  while (i >= 0) {
    const antes = t[i - 1];
    const despues = t[i + frase.length];
    const limite = (c) => !c || !/[\p{L}\p{N}]/u.test(c) || frase.startsWith(',') || frase.endsWith(',');
    if (limite(antes) && (prefijo || limite(despues))) n += 1;
    i = t.indexOf(frase, i + frase.length);
  }
  return n;
};

/**
 * Los avisos de un párrafo: oraciones que siguen iguales, vocabulario de la
 * lista que el original no traía, rayas nuevas, «se vio los…» y remisiones a
 * tablas o figuras que se perdieron. Con `tramos` (lo que el
 * tesista resaltó en rojo), solo avisa de las oraciones de esos tramos.
 */
function avisosDelParrafo(id, original, nuevo, tramos = null) {
  const avisos = [];
  const { iguales, total } = identicas(original, nuevo, tramos);
  if (iguales > 0 && total > 0) {
    avisos.push(
      `¶${id}: ${iguales} de ${total} oraciones siguen idénticas al original. Si no es un párrafo que ` +
        'solo partiste, reescríbelo desde la idea, también el cuerpo, y vuelve a mandarlo',
    );
  }
  const nuevas = VOCABULARIO.filter((v) => cuantas(nuevo, v) > cuantas(original, v));
  const lista = (vs) => vs.map((v) => `«${v.replace('*', '…')}»`).join(', ');
  if (nuevas.length > 0) avisos.push(`¶${id}: metiste ${lista(nuevas)}; cámbialo por la palabra corriente`);
  const quedan = VOCABULARIO.filter((v) => cuantas(nuevo, v) > 0 && !nuevas.includes(v));
  if (quedan.length > 0) avisos.push(`¶${id}: sigue ${lista(quedan)}, que delata; quítalo`);
  // Las rayas (—) se avisan en avisosDeMolde, vengan o no del original.
  const concordancia = [...String(nuevo).matchAll(SE_SINGULAR_CON_PLURAL)].map((m) => `«${m[0]}»`);
  if (concordancia.length > 0) {
    avisos.push(
      `¶${id}: ${concordancia.join(', ')}: el verbo va en plural con un sujeto en plural ` +
        '(«se observaron los resultados»); corrígelo',
    );
  }
  const remisiones = (s) => new Set((String(s).match(REMISION) ?? []).map((r) => r.toLowerCase().replace(/\s+/g, ' ')));
  const despues = remisiones(nuevo);
  const perdidas = [...remisiones(original)].filter((r) => !despues.has(r));
  if (perdidas.length > 0) {
    avisos.push(`¶${id}: se perdió ${perdidas.map((r) => `«${r}»`).join(', ')}; el texto tiene que seguir remitiendo a ella`);
  }
  avisos.push(...avisosDeRitmo(id, original, nuevo));
  avisos.push(...avisosDeMolde(id, nuevo));
  return avisos;
}

/** Palabras de una oración, sin contar las claves de cita. */
const palabrasDe = (oracion) =>
  String(oracion)
    .replace(/\[AR[0-9A-F]{8}(?::[^\]\n]{1,40})?\]/gi, '')
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** Tope de una oración y lo que cuenta como larga, de la regla 2 de la receta (4.5). */
const ORACION_TOPE = 55;
const ORACION_LARGA = 40;
/** Media por debajo de la cual el párrafo quedó partido en frases cortas, lo que subió la IA (8-dic-2026). */
const MEDIA_CORTA = 20;

/**
 * El ritmo que pide la receta (11-dic-2026, para llegar a 0 % a la primera):
 * ninguna oración de más de unas 55 palabras, sin rachas de tres largas, y
 * sin partir en frases cortas un párrafo que no las tenía. Avisos, no rechazos:
 * con ChatGPT tampoco se rechaza (no entra en `avisosDeMolde`).
 */
function avisosDeRitmo(id, original, nuevo) {
  const avisos = [];
  const largos = oraciones(nuevo).map(palabrasDe).filter((n) => n > 0);
  if (largos.length === 0) return avisos;
  const enorme = Math.max(...largos);
  if (enorme > ORACION_TOPE) {
    avisos.push(`¶${id}: tiene una oración de ${enorme} palabras; pártela donde cambia la idea (tope de unas ${ORACION_TOPE})`);
  }
  let racha = 0;
  let peor = 0;
  for (const n of largos) {
    racha = n >= ORACION_LARGA ? racha + 1 : 0;
    peor = Math.max(peor, racha);
  }
  if (peor >= 3) {
    avisos.push(`¶${id}: ${peor} oraciones seguidas de ${ORACION_LARGA} palabras o más; alterna con una de largo medio`);
  }
  const media = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const antes = oraciones(original).map(palabrasDe).filter((n) => n > 0);
  if (largos.length >= 3 && media(largos) < MEDIA_CORTA && antes.length > 0 && media(antes) >= MEDIA_CORTA) {
    avisos.push(
      `¶${id}: quedó partido en frases cortas (media de ${Math.round(media(largos))} palabras); eso sube la IA. Funde ` +
        'las oraciones (media de 30 a 37 palabras), con largos desiguales',
    );
  }
  return avisos;
}

/**
 * Relleno que Turnitin siguió marcando en textos ya humanizados (prueba de la
 * 4.5, 9-dic-2026): frases de cierre que suenan a conclusión de manual y no
 * dicen nada del caso.
 */
const RELLENO = [
  'sostenible e integral', 'cada vez más competitivo', 'cada vez más cambiante', 'competitivo y cambiante',
  'más sostenible', 'de manera integral', 'de forma integral', 'en un mundo cada vez', 'en un contexto cada vez',
  'en un entorno cada vez', 'toma de decisiones informadas', 'de manera eficiente y eficaz', 'eficiente y eficaz',
];

/** «va de -1 a +1», «oscila entre −1 y 1»: cómo funciona el coeficiente, que es de manual. */
const RANGO_DEL_COEFICIENTE = /(?:de|entre)\s*[-−–]\s?1(?:[.,]0+)?\s*(?:a|y|hasta)\s*\+?\s?1(?:[.,]0+)?(?!\d|[.,]\d)/iu;

/** «confirma la hipótesis planteada», «se corrobora la hipótesis». */
const CIERRE_DE_HIPOTESIS = /\b(?:confirma|corrobora|valida|respalda|comprueba|ratifica)\w*\s+(?:así\s+)?la\s+hipótesis/iu;

/** Un estadístico con su valor: «Rho = 0,736», «r de 0,61», «p = 0,000», «p < 0,05». */
const ESTADISTICO = /\b(?:rho|r|p|t|f|chi|x2|χ2|r2|β|beta)\b\s*(?:de|fue|=|<|>|≤|≥|igual a)\s*[-−]?\d/iu;

/** «y ese resultado indica…», «este dato muestra…»: el cierre de molde de las conclusiones. */
const CIERRE_DE_MOLDE =
  /\b(?:y\s+)?(?:ese|este|dicho|tal)\s+(?:resultado|dato|hallazgo|valor|porcentaje|nivel)\s+(?:indica|muestra|revela|evidencia|sugiere|refleja|demuestra|confirma|señala)/iu;

/**
 * «Esta percepción muestra que…», «Ambos valores reflejan…», «Esta medida responde a…»: una
 * oración aparte que solo comenta la anterior. Es lo que ChatGPT puso en su lugar cuando se le
 * rechazaron el punto y coma y el «…, resultado que…» (prueba G2, 10-dic-2026). La primera
 * oración del párrafo no cuenta.
 */
// Con un inciso delante también: «…; en conjunto, estas valoraciones muestran…» (G4, 10-dic-2026).
const COMENTARIO_DEMOSTRATIVO =
  /^(?:(?:en\s+conjunto|en\s+suma|en\s+general|en\s+resumen|en\s+síntesis|en\s+definitiva|en\s+términos\s+generales|así|por\s+tanto|por\s+ello|por\s+lo\s+tanto|de\s+este\s+modo|de\s+esta\s+forma|de\s+esta\s+manera|con\s+ello|globalmente|tomad[ao]s\s+en\s+conjunto),?\s+)?(?:est[ae]s?|es[ae]s?|ambos|ambas|dich[ao]s?|tal(?:es)?)\s+(?:\p{L}+\s+){1,2}(?:muestran?|indican?|reflejan?|responden?|evidencian?|señalan?|expresan?|revelan?|sugieren?|confirman?|demuestran?|ponen? de manifiesto|dejan? ver)\b/iu;

/**
 * Arranques de oración de manual de metodología: «Para recopilar los datos se utilizó…»,
 * «Respecto a la confiabilidad…», «Una vez recogidas…», «Asimismo, …», «Debido a que…». Con
 * dos en el mismo párrafo, el párrafo suena a plantilla: es lo que dejó ChatGPT en la segunda
 * pasada y Turnitin marcó toda la metodología (G3, 10-dic-2026: de «*%» a 26 %).
 */
const ARRANQUE_DE_MANUAL = [
  /^para\s+(?:\p{L}+(?:ar|er|ir)|(?:la|el|los|las)\s+\p{L}+)\b[^.;]{0,80}?\bse\s+(?:utiliz|emple|aplic|us|evalu|realiz|consider|trabaj)\p{L}*/iu,
  /^(?:respecto\s+(?:a|al|de)|con\s+respecto\s+a|en\s+cuanto\s+a|en\s+lo\s+que\s+respecta\s+a|en\s+relación\s+(?:a|con))\b/iu,
  /^una\s+vez\s+\p{L}+(?:ad|id)[oa]s?\b/iu,
  /^(?:asimismo|del\s+mismo\s+modo|de\s+igual\s+(?:forma|modo|manera)|igualmente)\b/iu,
  /^(?:debido\s+a\s+que|dado\s+que|puesto\s+que)\b/iu,
];
const arrancaDeManual = (oracion) => ARRANQUE_DE_MANUAL.some((re) => re.test(String(oracion).trim()));

/**
 * «…la regulación emocional y la colaboración interpersonal, junto con la resiliencia…»: el
 * humanizador rompe así la enumeración «A, B y C», y Huella siguió marcando esos párrafos
 * (cliente, 10-dic-2026). Sin coma delante («la escala EIS junto con métricas…») es uso normal.
 */
const JUNTO_CON_EN_ENUMERACION = /,\s+junto\s+con\b/giu;

/** La raya (—) como inciso: Huella la marcó en párrafos humanizados (cliente, 10-dic-2026). */
const RAYA = /—/g;

/**
 * Metodología de manual: lo único que Turnitin seguía contando en el «*%» de ChatGPT (G5,
 * 10-dic-2026, hoja testigo: diseño, población, instrumento, procesamiento y ética). Contada
 * desde el caso, con el término al final o entre paréntesis, dio 0 % (G6). Dos rasgos:
 * la oración que define («La investigación fue aplicada porque…», «Se adoptó un enfoque
 * cuantitativo, pues…») y las frases de plantilla del procesamiento y la ética.
 */
const DEFINE_LA_METODOLOGIA = [
  /^(?:la|el)\s+(?:investigación|estudio|diseño|enfoque|tipo|nivel|alcance|población|muestra|muestreo|técnica|instrumento|encuesta|cuestionario|validez|confiabilidad)\b[^.;]{0,40}?\b(?:fue|es|era|estuvo|se\s+(?:basó|conformó|determinó|estableció|realizó|ubicó|enmarcó))\b/iu,
  /^se\s+(?:adoptó|empleó|utilizó|usó|aplicó|eligió|optó\s+por|trabajó\s+con|asumió)\s+(?:un|una|el|la)\s+(?:enfoque|diseño|muestreo|técnica|instrumento|tipo|nivel|alcance)\b/iu,
];
const FRASE_DE_MANUAL_METODOLOGIA =
  /\bse\s+codificaron\b|\b(?:se\s+)?(?:ingresaron|registraron|trasladaron|organizaron|vaciaron)\s+(?:en|a)\s+una\s+base\s+de\s+datos|\bse\s+calcularon\s+(?:las\s+)?frecuencias|\banálisis\s+descriptivo\s+(?:incluyó|consistió|comprendió)|\bse\s+(?:protegió|respetó|garantizó|resguardó|mantuvo)\s+(?:la\s+)?(?:confidencialidad|identidad|anonimato|privacidad)|\bprincipios\s+éticos\s+(?:de|planteados|propuestos)\b|\bprincipios\s+(?:planteados|propuestos|formulados|establecidos|enunciados)\s+por\b|\bse\s+(?:guió|rigió|ciñó|apegó)\s+(?:por|a)\b|\b(?:en\s+cuanto\s+a|respecto\s+a|en\s+relación\s+con|con\s+respecto\s+a)\s+(?:los\s+)?aspectos\s+éticos\b/giu;

function metodologiaDeManual(partes) {
  const define = partes.filter((o) => DEFINE_LA_METODOLOGIA.some((re) => re.test(o.trim())));
  const frases = partes.join(' ').match(FRASE_DE_MANUAL_METODOLOGIA) ?? [];
  return { define, frases, total: define.length + frases.length };
}

/** Una recomendación: «Se recomienda…», «se les sugiere…», «Recomendamos…». */
const ES_RECOMENDACION = /\bse\s+(?:les?\s+)?(?:recomienda|sugiere|propone)\b|^(?:recomendamos|sugerimos)\b/iu;

/** «ya que esta variable mostró un nivel regular», «dado que el 45 % …»: la conclusión otra vez. */
const JUSTIFICA_CON_EL_RESULTADO =
  /\b(?:ya\s+que|dado\s+que|puesto\s+que|debido\s+a\s+que|pues|porque)\b[^.]*?(?:\d+(?:[.,]\d+)?\s?%|\d+[.,]\d{2,}|nivel\s+(?:bajo|regular|medio|moderado|alto|deficiente|eficiente|bueno|malo)|(?:mostró|obtuvo|alcanzó|presentó|registró|evidenció))/iu;

/**
 * Los moldes que sobrevivieron a una buena reescritura en la prueba de la 4.5
 * (claude.ai, 9-dic-2026): el texto nuevo los trae aunque no haya ninguna
 * palabra de la lista. Se avisa sobre el texto nuevo, venga o no del original.
 */
function avisosDeMolde(id, nuevo) {
  const avisos = [];
  const texto = String(nuevo);
  const relleno = RELLENO.filter((r) => cuantas(texto, r) > 0);
  if (relleno.length > 0) {
    avisos.push(
      `¶${id}: ${relleno.map((r) => `«${r}»`).join(', ')} es relleno de cierre; dilo con el dato del caso o quítalo`,
    );
  }
  const rayas = veces(texto, RAYA);
  if (rayas > 0) {
    avisos.push(`¶${id}: lleva ${rayas === 1 ? 'una raya' : `${rayas} rayas`} (—); usa coma, punto o paréntesis`);
  }
  if (veces(texto, JUNTO_CON_EN_ENUMERACION) > 0) {
    avisos.push(
      `¶${id}: «…, junto con…» para cerrar una enumeración es molde; di «A, B y C», o parte la oración y da ` +
        'a lo último su propio verbo',
    );
  }
  if (RANGO_DEL_COEFICIENTE.test(texto)) {
    avisos.push(
      `¶${id}: explica cómo va el coeficiente (de -1 a +1); eso es de manual, no de resultados: quítalo y deja ` +
        'solo lo que salió',
    );
  }
  const partes = oraciones(texto);
  // También detrás de punto y coma: «…; esta distribución muestra que…» (G3, 10-dic-2026).
  const trozos = partes.flatMap((o) => o.split(/;\s*/)).filter(Boolean);
  const comentarios = trozos.slice(1).filter((o) => COMENTARIO_DEMOSTRATIVO.test(o));
  if (comentarios.length > 0) {
    const abre = comentarios.map((o) => `«${o.split(/\s+/).slice(0, 3).join(' ')}…»`).join(', ');
    avisos.push(
      `¶${id}: ${abre} solo comenta lo anterior (en oración aparte o tras punto y coma); únelo a la oración ` +
        'del dato o quítalo si no dice nada nuevo',
    );
  }
  const metodologia = metodologiaDeManual(partes);
  if (metodologia.total >= 2) {
    const ejemplos = [
      ...metodologia.define.map((o) => `«${o.split(/\s+/).slice(0, 4).join(' ')}…»`),
      ...metodologia.frases.map((f) => `«${f}»`),
    ].join(', ');
    avisos.push(
      `¶${id}: metodología de manual (${ejemplos}); cuenta lo que se hizo en este caso, con los nombres y cifras ` +
        'que ya trae el documento, y deja el término técnico al final o entre paréntesis («…sin cambiar nada en ' +
        'el almacén, solo se midió una vez (diseño no experimental, transversal)»)',
    );
  }
  const deManual = partes.filter(arrancaDeManual);
  if (deManual.length >= 2) {
    const abre = deManual.map((o) => `«${o.split(/\s+/).slice(0, 3).join(' ')}…»`).join(', ');
    avisos.push(
      `¶${id}: ${abre} son arranques de manual de metodología; di lo que se hizo empezando por quién o ` +
        'qué («Tres expertos revisaron…», «Las respuestas pasaron a SPSS…»), sin la fórmula',
    );
  }
  const ultima = partes.at(-1) ?? '';
  if (partes.length > 1 && CIERRE_DE_HIPOTESIS.test(ultima) && partes.slice(0, -1).some((o) => ESTADISTICO.test(o))) {
    avisos.push(
      `¶${id}: cierra con «…confirma la hipótesis» después de dar ya el dato; la decisión va una vez, junto al ` +
        'estadístico, o en una oración que diga algo nuevo',
    );
  }
  if (ES_RECOMENDACION.test(texto.trim()) && JUSTIFICA_CON_EL_RESULTADO.test(texto)) {
    avisos.push(
      `¶${id}: la recomendación vuelve a contar el resultado («ya que… mostró…»); di qué hacer, quién y cómo, ` +
        'sin repetir la conclusión',
    );
  }
  return avisos;
}

/** «…, resultado que vincula…», «…, dato que señala…»: el cierre con que ChatGPT remata las oraciones. */
const CIERRE_CON_QUE =
  /,\s+(?:resultado|dato|aporte|situación|problema|hallazgo|valor|valores|aspecto|hecho|cifra|porcentaje)\s+que\s/giu;

/** «Primera:», «2.», «a)»: el ordinal de una conclusión o recomendación. */
const ORDINAL = /^\s*(?:(?:primer[oa]?|segund[oa]|tercer[oa]?|cuart[oa]|quint[oa]|sext[oa]|séptim[oa]|octav[oa])\s*[:.-]|\d+[.)-]|[a-h]\))\s*/iu;

const primerasPalabras = (texto, n) =>
  String(texto)
    .replace(ORDINAL, '')
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
    .slice(0, n)
    .join(' ');

const veces = (texto, re) => (String(texto).match(re) ?? []).length;

/**
 * Lo que con ChatGPT se rechaza en vez de avisar (9-dic-2026): en la prueba
 * recibió los avisos de molde, no corrigió ninguno y se los contó al tesista
 * como justificados. Devuelve el motivo, o null si el párrafo pasa.
 *
 * Con Claude siguen siendo avisos: él sí los corrige.
 */
function rechazoDeMolde(original, nuevo) {
  const antes = String(original);
  const texto = String(nuevo);
  const moldes = avisosDeMolde('x', texto).map((a) => a.replace(/^¶x:\s*/, ''));
  if (moldes.length > 0) return `${moldes.join('; ')}. Corrígelo y vuelve a mandarlo`;

  const puntoYComa = veces(texto, /;/g);
  if (puntoYComa > Math.max(1, veces(antes, /;/g))) {
    return (
      `lleva ${puntoYComa} punto y coma: une las ideas con punto y seguido o con «y», «pero», «porque»; ` +
      'como mucho uno cada tres párrafos'
    );
  }
  const cierres = veces(texto, CIERRE_CON_QUE);
  if (cierres > veces(antes, CIERRE_CON_QUE)) {
    return (
      'remata con «…, resultado que…» / «…, dato que…» / «…, aporte que…»: ese cierre delata; ' +
      'termina la oración en el dato o empieza otra que diga algo nuevo'
    );
  }
  const largoAntes = antes.replace(/\s+/g, '').length;
  const largoDespues = texto.replace(/\s+/g, '').length;
  if (largoAntes >= 200 && largoDespues < largoAntes * 0.75) {
    return (
      `quedó un ${Math.round(100 - (100 * largoDespues) / largoAntes)} % más corto que el original: humanizar no ` +
      'es resumir; reescribe todas las ideas, con su detalle'
    );
  }
  const n = 4;
  const abre = primerasPalabras(texto, n);
  if (ORDINAL.test(antes) && abre.split(' ').length === n && abre === primerasPalabras(antes, n)) {
    return `empieza igual que el original («${abre}…»): que esta conclusión o recomendación entre de otra forma`;
  }
  return null;
}

/** Los números con decimales que dice un párrafo: «0,736», «45,2». */
// «0,000» y «0,05» salen en cada contraste y no cuentan como dato repetido.
const decimales = (texto) =>
  new Set(
    (String(texto).match(/\d+[.,]\d{2,}/g) ?? [])
      .map((n) => n.replace('.', ','))
      .filter((n) => !/^0,0\d*$/.test(n)),
  );

/**
 * Lo que se ve en el conjunto de lo humanizado y no en un párrafo solo:
 * conclusiones que cierran todas con el mismo molde y un párrafo que repite el
 * dato del de al lado. `entradas` son [id, texto].
 */
function avisosDeConjunto(entradas) {
  const avisos = [];
  const lista = entradas.map(([id, texto]) => [String(id), String(texto)]);
  // Comparar solo prosa con su original; las llamadas antiguas [id, texto] siguen siendo válidas.
  const prosa = entradas.filter(([, texto, original]) => typeof original === 'string' && palabrasDe(texto) >= 12 && palabrasDe(original) >= 12);
  if (prosa.length >= 10) {
    const reparto = new Map();
    for (const [, texto] of prosa) {
      const n = oraciones(texto).length;
      reparto.set(n, (reparto.get(n) ?? 0) + 1);
    }
    const [numero, cantidad] = [...reparto].sort((a, b) => b[1] - a[1])[0];
    const antes = prosa.filter(([, , original]) => oraciones(original).length === numero).length;
    if (cantidad >= prosa.length * 0.7 && antes < prosa.length * 0.7) {
      avisos.push(`MOLDE DE ORACIONES: ${cantidad} de ${prosa.length} párrafos humanizados tienen ${numero} oraciones; ` +
        `en el original eran ${antes}. Recupera la variedad según las ideas, sin partir en frases cortas ni forzar otro molde.`);
    }
    const original = prosa.map(([, , t]) => t).join('\n');
    const nuevo = prosa.map(([, t]) => t).join('\n');
    for (const enlace of ['porque', 'de modo que', 'ya que', 'así que', 'por eso']) {
      const a = cuantas(original, enlace);
      const b = cuantas(nuevo, enlace);
      if (b >= 5 && b >= a * 3 && b - a >= 4) {
        avisos.push(`MOLDE DE ENLACES: «${enlace}» creció de ${a} a ${b} en todo lo humanizado. Revisa las uniones ` +
          'según las ideas; no lo sustituyas en cadena por otro enlace ni partas en frases cortas.');
      }
    }
  }

  // La misma apertura en tres o más párrafos humanizados (regla ENTRE BLOQUES de la 4.5, 11-dic-2026).
  const porApertura = new Map();
  for (const [id, t] of lista) {
    const a = apertura(t);
    if (a.split(' ').length < 2) continue;
    porApertura.set(a, [...(porApertura.get(a) ?? []), `¶${id}`]);
  }
  for (const [a, ids] of porApertura) {
    if (ids.length >= 3) {
      avisos.push(`${ids.join(', ')} empiezan igual («${a}…»): deja así uno y que los demás entren de otra forma`);
    }
  }
  const comienzo = (t) => t.replace(/\[AR[0-9A-F]{8}(?::[^\]\n]{1,40})?\]/gi, '').trim().toLowerCase();
  const conConector = lista.filter(([, t]) => CONECTOR_DE_ENTRADA.test(comienzo(t))).map(([id]) => `¶${id}`);
  if (conConector.length > Math.max(3, Math.round(lista.length / 5))) {
    avisos.push(
      `${conConector.length} párrafos humanizados abren con un conector («asimismo», «por su parte», «en ese ` +
        `sentido»…): ${conConector.slice(0, 8).join(', ')}${conConector.length > 8 ? '…' : ''}. Que la mayoría ` +
        'empiece por quién o qué',
    );
  }

  const conCierre = lista.filter(([, t]) => CIERRE_DE_MOLDE.test(t)).map(([id]) => `¶${id}`);
  if (conCierre.length >= 2) {
    avisos.push(
      `${conCierre.join(', ')} cierran con el mismo molde («y ese resultado indica…», «este dato muestra…»): ` +
        'que cada uno termine distinto, o en el dato',
    );
  }

  const numericos = lista
    .map(([id, t]) => [Number(id), id, decimales(t)])
    .filter(([n, , d]) => Number.isFinite(n) && d.size > 0)
    .sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < numericos.length; i += 1) {
    const [nA, idA, dA] = numericos[i - 1];
    const [nB, idB, dB] = numericos[i];
    if (nB - nA > 1) continue;
    const comunes = [...dB].filter((d) => dA.has(d));
    if (comunes.length > 0) {
      avisos.push(
        // La cifra no se puede quitar (comprobarReescritura la exige): ChatGPT lo dijo así al tesista,
        // 10-dic-2026. Lo que sí se puede es no dedicarle una oración aparte que solo la repite.
        `¶${idA} y ¶${idB} repiten ${comunes.map((d) => `«${d}»`).join(', ')}: la cifra se queda, pero en ¶${idB} ` +
          'va dentro de la oración que compara o interpreta, no en una oración aparte que solo la repite',
      );
    }
  }
  return avisos;
}

/**
 * Las muletillas de TODO lo humanizado del documento, no de una tanda: cada
 * tanda por separado se ve bien y el documento entero repite «vale decir que»
 * ocho veces.
 */
function muletillas(textos) {
  const todo = textos.join('\n');
  const palabras = todo.split(/\s+/).filter(Boolean).length;
  const tope = Math.max(2, Math.round(palabras / 2500));
  return MULETILLAS.map((frase) => ({ frase: frase.replace(/^,\s*|,$/g, ''), veces: cuantas(todo, frase), tope }))
    .filter((m) => m.veces > (m.frase === 'tiene que' || m.frase === 'no es' || m.frase === 'sino' ? tope * 3 : tope))
    .sort((a, b) => b.veces - a.veces);
}

/** Las dos primeras palabras de un párrafo, sin la clave de cita: «asimismo se», «por su». */
const apertura = (parrafo) =>
  String(parrafo)
    .replace(/\[AR[0-9A-F]{8}(?::[^\]\n]{1,40})?\]/gi, '')
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
    .slice(0, 2)
    .join(' ');

/** Conectores con que el modelo abre párrafo tras párrafo. */
const CONECTOR_DE_ENTRADA =
  /^(asimismo|además|finalmente|por último|del mismo modo|de igual (?:forma|modo|manera)|igualmente|por su parte|en ese sentido|en este sentido|en consecuencia|por consiguiente|por ello|por otro lado|de manera similar|en contraste|en esa línea|en esta línea|siguiendo esta línea|a la par|paralelamente)\b/;

/** «Apellido [AR…:n]», «Apellido (2024)» o «Apellido et al. (2024)» abriendo el párrafo. */
const ABRE_CON_AUTOR = /^[A-ZÁÉÍÓÚÑ][\p{L}-]+(?:\s+(?:y|et al\.|e)\s*[A-ZÁÉÍÓÚÑ]?[\p{L}.-]*)*\s*(?:\[AR[0-9A-F]{8}:n\]|\(\d{4}\))/u;

/**
 * Lo que se ve en un capítulo entero ya guardado, sin original con que
 * comparar: vocabulario de modelo, rayas y el molde de apertura entre párrafos,
 * que es lo que más marcó Turnitin en el capítulo de prueba. Lista de líneas.
 *
 * Recibe los párrafos de prosa (sin títulos ni tablas).
 */
function avisosDeCapitulo(parrafos) {
  const avisos = [];
  const texto = parrafos.join('\n');

  const vocabulario = VOCABULARIO.map((v) => [v, cuantas(texto, v)]).filter(([, n]) => n > 0);
  if (vocabulario.length > 0) {
    avisos.push(
      `Vocabulario de modelo: ${vocabulario.map(([v, n]) => `«${v.replace('*', '…')}» ${n}`).join(', ')}. ` +
        'Cámbialo por la palabra corriente.',
    );
  }

  const rayas = (texto.match(/—/g) ?? []).length;
  if (rayas > 0) avisos.push(`${rayas} rayas (—): cámbialas por coma, punto o paréntesis.`);

  const aperturas = new Map();
  for (const p of parrafos) {
    const a = apertura(p);
    if (a) aperturas.set(a, (aperturas.get(a) ?? 0) + 1);
  }
  for (const [a, n] of aperturas) {
    if (n >= 3 && n >= parrafos.length * 0.2) {
      avisos.push(`${n} párrafos abren igual («${a}…»): que cada uno entre de una forma distinta.`);
    }
  }

  // «Asimismo, el…», «Asimismo, la…»: las dos primeras palabras cambian y el
  // molde es el mismo. Se cuenta el conector de entrada por su cuenta.
  const conectores = new Map();
  for (const p of parrafos) {
    const c = CONECTOR_DE_ENTRADA.exec(p.trim().toLowerCase())?.[1];
    if (c) conectores.set(c, (conectores.get(c) ?? 0) + 1);
  }
  const conConector = [...conectores.values()].reduce((a, b) => a + b, 0);
  if (conConector >= 4 && conConector >= parrafos.length * 0.3) {
    const lista = [...conectores].sort((x, y) => y[1] - x[1]).map(([c, n]) => `«${c}» ${n}`).join(', ');
    avisos.push(
      `${conConector} de ${parrafos.length} párrafos abren con un conector (${lista}): la mayoría no lo ` +
        'necesita; empieza por lo que el párrafo afirma.',
    );
  }

  let seguidos = 0;
  let maximo = 0;
  for (const p of parrafos) {
    seguidos = ABRE_CON_AUTOR.test(p.trim()) ? seguidos + 1 : 0;
    maximo = Math.max(maximo, seguidos);
  }
  if (maximo >= 4) {
    avisos.push(
      `${maximo} párrafos seguidos abren con el autor y su cita, con la misma plantilla: en unos empieza por el ` +
        'hallazgo o por el contexto, y deja la cita dentro de la oración.',
    );
  }
  return avisos;
}

module.exports = {
  oraciones,
  identicas,
  cuantas,
  avisosDelParrafo,
  avisosDeMolde,
  rechazoDeMolde,
  avisosDeConjunto,
  RANGO_DEL_COEFICIENTE,
  COMENTARIO_DEMOSTRATIVO,
  arrancaDeManual,
  metodologiaDeManual,
  avisosDeCapitulo,
  muletillas,
  VOCABULARIO,
  MULETILLAS,
  RELLENO,
};
