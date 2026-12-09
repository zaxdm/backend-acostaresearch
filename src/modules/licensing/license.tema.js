'use strict';

/**
 * Una licencia, un tema (22-nov-2026).
 *
 * EL HUECO QUE CIERRA
 * -------------------
 * `redactar` entregaba el método sin mirar si había proyecto guardado ni de qué
 * tema era. Bastaba con decirle a Claude «no guardes mi avance» para llevar dos
 * tesis distintas con una sola licencia: el detector busca licencias
 * COMPARTIDAS (dos chats a la vez, temas distintos en el mismo minuto), no a una
 * persona que hace la tesis A el lunes y la B el jueves.
 *
 * LA REGLA
 * --------
 * - La fase del tema (la primera del catálogo) va siempre: sin ella no hay tema.
 * - Las demás fases y las herramientas de apoyo piden un tema guardado. Sin él,
 *   no se entrega nada ni se descuenta cupo: Claude lo pregunta y lo guarda.
 * - Con tema guardado, Claude manda en cada llamada de qué trata la tesis de
 *   ESA conversación. Si no tiene nada que ver con el guardado, no se entrega y
 *   queda una alerta OTRO_TEMA en el panel. La alerta NO revoca: solo avisa.
 * - El tema guardado tampoco se puede reescribir con otro tema por
 *   `guardar_avance` una vez que hay trabajo: sería la misma puerta por el lado.
 *   Cambiarlo de verdad es «empezar de cero» (con su tope) o el administrador.
 *
 * LO QUE NO ES
 * ------------
 * Un candado perfecto. Quien cuenta el tema es Claude, y un usuario con malicia
 * puede pedirle que diga el guardado. Cierra la puerta para casi todos, y para
 * el resto queda la alerta.
 *
 * LA COMPARACIÓN
 * --------------
 * Sin modelos: cuesta cero y responde igual siempre. Se quitan tildes, palabras
 * vacías y las palabras que tiene CUALQUIER tesis («influencia», «estudiantes»,
 * «universidad», «Lima»…), se recorta cada palabra a su raíz (seis letras: así
 * «motivación» y «motivacional» son la misma) y se cuentan las raíces en común.
 * Tolerante a propósito: cambiar el orden, decir una variable de otra forma o
 * acotar la población pasa; un tema sin variables en común es otro tema.
 */

const prisma = require('../../lib/prisma');
const logger = require('../../config/logger');
const { perfilDe, TALLER } = require('../productos/producto.perfil');

/** Raíces en común a partir de las cuales dos temas son el mismo. */
const COMUNES_MISMO_TEMA = 2;

/**
 * Con un tema muy corto (una o dos raíces) basta con una en común: «ansiedad»
 * frente a «ansiedad en adolescentes de Huancayo» es el mismo tema.
 */
const RAICES_DE_UN_TEMA_CORTO = 2;

/** Largo de la raíz. Seis letras juntan singular, plural y derivadas cercanas. */
const LARGO_RAIZ = 6;

/** Palabras de menos letras no dicen de qué trata nada. */
const MINIMO_LETRAS = 4;

/** No se repite la misma alerta dentro de esta ventana. */
const ANTIRREPETICION_HORAS = 24;

/**
 * Lo que no distingue un tema de otro: palabras vacías y lo que trae cualquier
 * título de tesis (relación, estudiantes, universidad, empresa, años, Perú…).
 * Si se quedaran, dos tesis distintas de la misma universidad compartirían
 * «estudiantes», «universidad» y «Lima», y pasarían por la misma.
 */
const VACIAS = new Set(
  [
    // Palabras vacías del castellano.
    'para', 'como', 'sobre', 'entre', 'desde', 'hasta', 'hacia', 'segun', 'durante', 'mediante',
    'cual', 'cuales', 'cuanto', 'donde', 'cuando', 'este', 'esta', 'estos', 'estas', 'ese', 'esa',
    'esos', 'esas', 'aquel', 'aquella', 'otro', 'otra', 'otros', 'otras', 'todo', 'toda', 'todos',
    'todas', 'cada', 'mismo', 'misma', 'sus', 'suyo', 'suya', 'nuestro', 'nuestra', 'tiene',
    'tienen', 'sera', 'seran', 'estan', 'esta', 'hace', 'hacer', 'parte', 'tipo', 'forma', 'modo',
    'manera', 'tanto', 'tambien', 'pero', 'porque', 'pues', 'muy', 'mas', 'menos', 'bien', 'mejor',
    'tema', 'temas', 'tesis', 'trabajo', 'proyecto', 'titulo', 'quiero', 'sobre',
    // Lo que trae cualquier título de investigación.
    'influencia', 'incidencia', 'relacion', 'relaciones', 'efecto', 'efectos', 'impacto',
    'factores', 'factor', 'nivel', 'niveles', 'grado', 'analisis', 'estudio', 'estudios', 'caso',
    'casos', 'propuesta', 'diseno', 'aplicacion', 'evaluacion', 'determinacion', 'percepcion',
    'estrategia', 'estrategias', 'programa', 'modelo', 'variable', 'variables', 'dimension',
    'dimensiones', 'investigacion', 'enfoque', 'cuantitativo', 'cualitativo', 'correlacional',
    'descriptivo', 'experimental', 'revision', 'sistematica', 'articulo', 'experiencia',
    'profesional', 'suficiencia', 'mejora', 'implementacion', 'desarrollo', 'gestion',
    // Poblaciones y lugares genéricos.
    'estudiantes', 'estudiante', 'alumnos', 'alumno', 'docentes', 'docente', 'profesores',
    'trabajadores', 'colaboradores', 'personal', 'usuarios', 'clientes', 'poblacion', 'muestra',
    'universidad', 'universidades', 'universitarios', 'universitario', 'institucion',
    'instituciones', 'educativa', 'educativas', 'empresa', 'empresas', 'colegio', 'escuela',
    'facultad', 'distrito', 'provincia', 'region', 'departamento', 'ciudad', 'municipalidad',
    'local', 'nacional', 'privada', 'publica', 'privadas', 'publicas', 'peru', 'peruana',
    'peruano', 'lima', 'periodo', 'year', 'anio',
  ].map((p) => p.normalize('NFD').replace(/[̀-ͯ]/g, '')),
);

/** Minúsculas, sin tildes ni signos. */
function normalizar(texto) {
  return String(texto ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
}

/** Las raíces que dicen de qué trata un texto. */
function raices(texto) {
  const salida = new Set();
  for (const palabra of normalizar(texto).split(' ')) {
    if (palabra.length < MINIMO_LETRAS) continue;
    if (/^\d+$/.test(palabra)) continue;
    if (VACIAS.has(palabra)) continue;
    salida.add(palabra.slice(0, LARGO_RAIZ));
  }
  return salida;
}

/**
 * ¿Es el mismo tema? `{ mismo, comunes, sePuedeJuzgar }`.
 *
 * Sin raíces en alguno de los dos no se puede juzgar, y se da por bueno: mejor
 * dejar pasar un «mi tesis» que cortarle el trabajo a quien no se explicó.
 */
function comparar(guardado, actual) {
  const a = raices(guardado);
  const b = raices(actual);
  if (a.size === 0 || b.size === 0) return { mismo: true, comunes: [], sePuedeJuzgar: false };

  const comunes = [...a].filter((r) => b.has(r));
  const corto = Math.min(a.size, b.size) <= RAICES_DE_UN_TEMA_CORTO;
  const mismo = comunes.length >= COMUNES_MISMO_TEMA || (corto && comunes.length >= 1);
  return { mismo, comunes, sePuedeJuzgar: true };
}

/**
 * ¿Es de este tema un documento entero (un avance o un Word subido)?
 *
 * Basta con que aparezca en él la mitad de las raíces del tema: un marco
 * teórico sin carátula sigue hablando de sus variables, y el Word de otra
 * persona sobre otra cosa no las trae.
 */
function documentoEsDelTema(tema, textoDocumento) {
  const delTema = raices(tema);
  if (delTema.size === 0) return { mismo: true, presentes: [] };
  const delDocumento = raices(textoDocumento);
  if (delDocumento.size === 0) return { mismo: true, presentes: [] };

  const presentes = [...delTema].filter((r) => delDocumento.has(r));
  const hacenFalta = Math.min(COMUNES_MISMO_TEMA, delTema.size);
  return { mismo: presentes.length >= Math.max(hacenFalta, Math.ceil(delTema.size / 2)), presentes };
}

/**
 * ¿Se le aplica la regla a esta licencia?
 *
 * Solo a los productos de UN trabajo: tesis, TSP y artículo (empírico y de
 * revisión). No al informe estudiantil ni a las sesiones del docente, que por
 * naturaleza son varios; ni al Humanizador suelto, que se usa por documento; ni
 * al Taller, que forma para publicar. Tampoco a la licencia del administrador,
 * que prueba el método con temas distintos, ni a las de AcostaIA que no vienen
 * de una compra.
 */
function aplica(licencia) {
  const codigo = String(licencia?.productCode ?? '');
  if (/^HUMANIZ/i.test(codigo)) return false;
  if (licencia?.user?.role === 'ADMIN') return false;
  if (licencia?.user?.acostaiaId && !licencia?.acostaiaDeId) return false;

  const perfil = perfilDe(codigo);
  if (perfil === TALLER) return false;
  return perfil.tipo === 'tesis' || perfil.tipo === 'articulo';
}

/** Las licencias que pueden llevar varias tesis no se cortan ni se alertan. */
function conVarias(licencia) {
  return Boolean(licencia?.variasTesis);
}

/**
 * Deja la alerta OTRO_TEMA en el panel, una vez al día como mucho.
 *
 * Nivel ALERTA y sin acción: la vigilancia de licencias compartidas
 * (`license.watch`) solo revoca con SOSPECHA_ALTA y señales de reparto, así
 * que esto no puede cortar el acceso de nadie. No manda ntfy ni correos: el
 * administrador la ve en /admin con las demás. Nunca lanza.
 */
async function anotarOtroTema(licencia, detalle) {
  if (!licencia?.id || conVarias(licencia) || licencia?.user?.trialLink) return;
  try {
    const reciente = await prisma.licenseAlert.findFirst({
      where: {
        licenseId: licencia.id,
        kind: 'OTRO_TEMA',
        createdAt: { gte: new Date(Date.now() - ANTIRREPETICION_HORAS * 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (reciente) return;
    await prisma.licenseAlert.create({
      data: {
        licenseId: licencia.id,
        kind: 'OTRO_TEMA',
        level: 'ALERTA',
        detalle: String(detalle).slice(0, 500),
      },
    });
  } catch (error) {
    logger.error({ err: error, licenseId: licencia.id }, 'No se pudo anotar la alerta de otro tema');
  }
}

/** Recorta un tema para citarlo en un mensaje o en la alerta. */
function citar(tema, largo = 160) {
  const t = String(tema ?? '').replace(/\s+/g, ' ').trim();
  return t.length > largo ? `${t.slice(0, largo)}…` : t;
}

const PARA_CAMBIAR =
  'Si de verdad cambió de tema (se lo cambió su asesor, por ejemplo), puede volver a empezar desde ' +
  '«Empezar de cero» en «Mi tesis» de acostaresearch.com, o escribir a soporte por WhatsApp para ' +
  'que lo revisemos.';

/** Lo que se le dice a Claude cuando todavía no hay tema guardado. */
function textoSinTema(obra) {
  return (
    `ANTES DE SEGUIR HACE FALTA EL TEMA. Este método se usa para UNA sola investigación y ${obra} ` +
    'todavía no tiene tema guardado, así que no se entrega esta parte (no se le ha descontado nada).' +
    '\n\n' +
    'Haz esto: si subió su avance o su documento, toma el título de ahí (léelo con "ver_mi_documento" ' +
    'o "mi_proyecto"); si no lo trae, PREGÚNTALE una sola vez cuál es el título o el tema de su ' +
    'investigación. Guárdalo con "guardar_avance" ("tema") y vuelve a llamar a esta herramienta con ' +
    'el mismo "tema". No le hagas repetir la fase del tema si ya la tiene avanzada: basta con el título.'
  );
}

/** Lo que se le dice a Claude cuando no mandó el tema de la conversación. */
const TEXTO_FALTA_EL_TEMA =
  'Falta "tema": manda en "tema" de qué trata la investigación de ESTA conversación (su título o ' +
  'sus variables, en palabras del tesista) y vuelve a llamar. No se ha entregado nada ni descontado nada.';

/** Lo que se le dice a Claude cuando la conversación es de otro tema. */
function textoOtroTema({ guardado, obra, variasTesis }) {
  if (variasTesis) {
    return (
      `Lo que pide no parece de ${obra} activa («${citar(guardado)}»). Este tesista lleva varios ` +
      'trabajos: pregúntale con cuál quiere trabajar y cámbialo con "elegir_proyecto". Si es uno ' +
      'nuevo que todavía no tiene, puede abrirlo desde su perfil en acostaresearch.com. No se ha ' +
      'entregado nada ni descontado nada.'
    );
  }
  return (
    `ESTA LICENCIA ES PARA UNA SOLA INVESTIGACIÓN: «${citar(guardado)}». Lo que se pide ahora es de ` +
    'otro tema, así que no se entrega (no se le ha descontado nada). Díselo con respeto y sin acusarle ' +
    `de nada: el método que compró es para ${obra}. ${PARA_CAMBIAR} Si en realidad es el mismo tema ` +
    'dicho de otra forma, vuelve a llamar con el título guardado en "tema".'
  );
}

/**
 * ¿Se puede entregar esta parte del método? Null si sí; si no, `{ texto }`.
 *
 * `proyecto` es el activo (o null). Anota la alerta cuando toca.
 */
async function revisarEntrega({ licencia, proyecto, tema, obra }) {
  const guardado = String(proyecto?.tema ?? '').trim();
  if (!guardado) return { texto: textoSinTema(obra), motivo: 'SIN_TEMA' };

  if (!String(tema ?? '').trim()) return { texto: TEXTO_FALTA_EL_TEMA, motivo: 'FALTA_TEMA' };

  const { mismo } = comparar(guardado, tema);
  if (mismo) return null;

  await anotarOtroTema(
    licencia,
    `Pidió el método para otro tema. Guardado: «${citar(guardado, 200)}». Pedido: «${citar(tema, 200)}».`,
  );
  return { texto: textoOtroTema({ guardado, obra, variasTesis: conVarias(licencia) }), motivo: 'OTRO_TEMA' };
}

/**
 * ¿Puede `guardar_avance` poner este tema? Null si sí; si no, `{ texto }`.
 *
 * Mientras el proyecto no tenga trabajo (ninguna fase con texto ni cerrada
 * fuera de la del tema), el tema se cambia libre: es justo lo que se hace en la
 * fase del tema, probar dos o tres hasta dar con el bueno. Con trabajo, solo un
 * ajuste del mismo tema.
 */
async function revisarCambioDeTema({ licencia, proyecto, temaNuevo, faseDelTema, obra }) {
  const guardado = String(proyecto?.tema ?? '').trim();
  if (!guardado || !String(temaNuevo ?? '').trim()) return null;

  const conTrabajo = (proyecto?.stages ?? []).some(
    (e) => e.skillCode !== faseDelTema && ((e.palabras ?? 0) > 0 || e.estado === 'LISTO'),
  );
  if (!conTrabajo) return null;

  const { mismo } = comparar(guardado, temaNuevo);
  if (mismo) return null;

  await anotarOtroTema(
    licencia,
    `Intentó cambiar el tema guardado. Guardado: «${citar(guardado, 200)}». Nuevo: «${citar(temaNuevo, 200)}».`,
  );
  return {
    texto:
      `NO se cambió el tema: ${obra} ya tiene trabajo guardado sobre «${citar(guardado)}», y ` +
      `«${citar(temaNuevo)}» es otro tema. ` +
      (conVarias(licencia)
        ? 'Este tesista lleva varios trabajos: si es otro, que lo abra desde su perfil y elíjalo con "elegir_proyecto".'
        : `Este método es para una sola investigación. ${PARA_CAMBIAR}`) +
      ' Si es un ajuste del mismo título, guarda el título ajustado conservando sus variables.',
  };
}

/**
 * ¿Es de su tema el documento que subió? Null si sí (o si no se puede juzgar).
 */
async function revisarDocumento({ licencia, proyecto, textoDocumento, nombre, obra }) {
  const guardado = String(proyecto?.tema ?? '').trim();
  if (!guardado || !String(textoDocumento ?? '').trim()) return null;

  const { mismo } = documentoEsDelTema(guardado, textoDocumento);
  if (mismo) return null;

  await anotarOtroTema(
    licencia,
    `Subió un documento de otro tema («${citar(nombre, 80)}»). Tema guardado: «${citar(guardado, 200)}».`,
  );
  return {
    texto:
      `El documento «${citar(nombre, 80)}» no parece de ${obra} («${citar(guardado)}»), así que no se ` +
      'trabaja sobre él. Pregúntale con respeto si subió el archivo correcto: si se equivocó, que suba ' +
      'el suyo con el enlace de "subir_mi_documento". ' +
      (conVarias(licencia)
        ? 'Si es de otro de sus trabajos, cámbialo antes con "elegir_proyecto".'
        : `Este método es para una sola investigación. ${PARA_CAMBIAR}`),
  };
}

/**
 * ¿Es una herramienta que sirve para cualquier documento? (6-dic-2026)
 *
 * Humanizar y bajar la similitud no producen la tesis: arreglan un texto que ya
 * existe. Una tesista con el método preguntó por qué no podía humanizar otro
 * trabajo suyo, y Benicio decidió que se pueda con cualquier documento. Lo
 * atado al tema siguen siendo las fases que la escriben.
 */
function esDeCualquierDocumento(skill) {
  return /humaniz|similitud/i.test(`${skill?.displayName ?? ''} ${skill?.code ?? ''}`);
}

/**
 * El aviso para Claude cuando el Word subido no es de su investigación, o null.
 *
 * Ya no frena: ese Word se puede humanizar o bajarle la similitud. Pero no es su
 * tesis, y Claude no lo puede usar para las fases ni tomar de él el tema.
 */
function avisoDeDocumentoAparte({ proyecto, textoDocumento, nombre, obra }) {
  const guardado = String(proyecto?.tema ?? '').trim();
  if (!guardado || !String(textoDocumento ?? '').trim()) return null;
  if (documentoEsDelTema(guardado, textoDocumento).mismo) return null;
  return (
    `«${citar(nombre, 80)}» es otro documento, distinto de ${obra} («${citar(guardado)}»). NO hay ningún ` +
    'bloqueo: humanizarlo o bajarle la similitud está permitido con cualquier documento, y se guarda con ' +
    '"humanizar_mi_documento" como siempre, sin tocar su proyecto. Solo dos cosas no se hacen con él: usarlo ' +
    'en las fases del método (no guardes nada de él con "guardar_capitulo") y cambiar el tema guardado por el ' +
    `suyo. Si te pide una fase del método sobre este documento, dile con respeto que el método es para ${obra}.`
  );
}

/**
 * ¿El Word que acaba de subir es de otra investigación? (6-dic-2026)
 *
 * Al subirlo por el enlace, sus capítulos pasaban a las fases y su formato al
 * proyecto. Si se sube un trabajo aparte para humanizarlo, eso pisaría su tesis
 * y abriría la puerta a llevar otra tesis por ahí. Solo en los productos con el
 * tema atado y con un tema guardado; ante la duda, no lo es.
 */
function subidaDeOtroTema({ productCode, proyecto, textoDocumento }) {
  if (!aplica({ productCode })) return false;
  const guardado = String(proyecto?.tema ?? '').trim();
  if (!guardado || !String(textoDocumento ?? '').trim()) return false;
  return !documentoEsDelTema(guardado, textoDocumento).mismo;
}

module.exports = {
  aplica,
  esDeCualquierDocumento,
  avisoDeDocumentoAparte,
  subidaDeOtroTema,
  conVarias,
  comparar,
  documentoEsDelTema,
  raices,
  revisarEntrega,
  revisarCambioDeTema,
  revisarDocumento,
  anotarOtroTema,
  TEXTO_FALTA_EL_TEMA,
  COMUNES_MISMO_TEMA,
};
