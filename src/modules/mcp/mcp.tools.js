'use strict';

const { McpServer, fromJsonSchema: esquemaDelSdk } = require('@modelcontextprotocol/server');
const env = require('../../config/env');
const logger = require('../../config/logger');
const skillService = require('../skills/skill.service');
const skillRunner = require('../skills/skill.runner');
const skillDelivery = require('../skills/skill.delivery');
const licenseService = require('../licensing/license.service');
const { analizarIntencion, RESPUESTA_RECHAZO } = require('../licensing/license.guard');
const prisma = require('../../lib/prisma');
const referenceService = require('../references/reference.service');
const propiasService = require('../references/propias.service');
const { completarSinDoi } = require('../references/identificar.service');
const projectService = require('../projects/project.service');
const projectRepository = require('../projects/project.repository');
const temaAtado = require('../licensing/license.tema');
const verificacion = require('../projects/project.verificacion');
const libroXlsx = require('../projects/project.libro');
const documentoService = require('../projects/documento.service');
const redaccion = require('../projects/redaccion.service');
const subidaFormato = require('../projects/project.subida-formato');
const formatoService = require('../formatos/formato.service');
const { NotFoundError } = require('../../shared/errors/AppError');
const { AjusteNoValido } = require('../projects/project.plantilla-ajustes');
const subidaMaterial = require('../projects/project.subida-material');
const subidaDocumento = require('../projects/project.subida-documento');
const { enlaceClic } = require('../../shared/utils/enlaceClic');
const enlaceCorto = require('../enlaces/enlaceCorto.service');
const recordatorio = require('./mcp.recordatorio');
const { conGuias, CIERRE_DE_LA_DESCRIPCION } = require('./mcp.guias');
const { conMedida } = require('./mcp.medida');

/**
 * Lo que dura un enlace del conector cuando quien lo pide no dice otra cosa.
 *
 * Todos los enlaces firmados de este backend duran media hora —subida de
 * documento, de formato, de material, de entrevistas, descarga— y hay una
 * llamada que no pasa sus minutos porque no los enseña al tesista. Al acortar
 * sí hacen falta: el código tiene que vencer a la vez que el token.
 */
const MINUTOS_POR_DEFECTO = 30;
const materialService = require('../projects/material.service');
const cualitativoService = require('../cualitativo/cualitativo.service');
const subidaEntrevistas = require('../cualitativo/cualitativo.enlaces');
const { CodificacionNoValida } = require('../cualitativo/cualitativo.codificacion');
const memosCualitativos = require('../cualitativo/cualitativo.memos');
const rEnlaces = require('../r/r.enlaces');
const consejos = require('../projects/project.consejos');
const normas = require('../projects/project.normas');
const { NUNCA_EN_EL_DOCUMENTO } = require('../projects/project.esquema');
const paises = require('../projects/project.pais');
const etapas = require('../projects/project.etapas');
const esquemaDeCapitulos = require('../projects/project.esquema');
const bloquesDeAnalisis = require('../projects/project.bloques');
const rService = require('../r/r.service');
const { perfilDe, verificaCitas, esRevision } = require('../productos/producto.perfil');
const scopusService = require('../scopus/scopus.service');
const tesisPeruanas = require('../scopus/scopus.alicia');
const corpusRevision = require('../references/corpus.revision');
const revistasScopus = require('../scopus/scopus.revistas');
const { MotorNoDisponible } = require('../r/r.motor');
const {
  REGLAS_DE_CONVERSACION,
  INSTRUCCIONES_DEL_SERVIDOR,
  REGLAS_DE_CONVERSACION_DOCENTE,
  INSTRUCCIONES_DEL_SERVIDOR_DOCENTE,
} = require('./mcp.conversacion');

/**
 * Cuántas veces puede ir a Scopus cada persona desde el conector.
 *
 * Lo mismo que la web (`scopusBuscarLimiter`): treinta cada diez minutos, buscar
 * y guardar en el mismo cubo, porque las dos cosas son una petición a Elsevier
 * y la clave de la casa tiene CUOTA SEMANAL para todos los compradores juntos.
 * Va en memoria y por proceso, como el limitador de la web.
 */
const SCOPUS_VENTANA_MS = 10 * 60 * 1000;
const SCOPUS_MAXIMO = 30;
const idasAScopus = new Map();

function puedeIrAScopus(userId, ahora = Date.now()) {
  const recientes = (idasAScopus.get(userId) ?? []).filter((t) => ahora - t < SCOPUS_VENTANA_MS);
  if (recientes.length >= SCOPUS_MAXIMO) {
    idasAScopus.set(userId, recientes);
    return false;
  }
  recientes.push(ahora);
  idasAScopus.set(userId, recientes);
  return true;
}

const SCOPUS_SIN_CUPO =
  'Ha buscado en Scopus muchas veces seguidas y hay que esperar unos minutos. Mientras tanto, ' +
  'sigue con "buscar_fuentes" o "buscar_en_la_literatura".';

/**
 * Los esquemas de las herramientas van en JSON Schema, no en Zod.
 *
 * El SDK de MCP necesita convertirlos a JSON Schema para responder a
 * `tools/list`, y solo sabe hacerlo desde Zod 4.2 en adelante. El resto del
 * backend valida con Zod 3 y actualizarlo entero por tres esquemas sería
 * cambiar código que ya funciona; `fromJsonSchema` deja el problema aquí
 * encerrado.
 */
/**
 * El salto de línea, con nombre corto.
 *
 * Se usaba en un mensaje SIN ESTAR DEFINIDA en ninguna parte: la rama de «no
 * hay resultados» de buscar_en_la_literatura lanzaba un ReferenceError en vez
 * de dar la explicación que tiene escrita. No lo cazó nadie porque solo se
 * llega ahí cuando una búsqueda no devuelve nada.
 */
const N = '\n';

/** La plantilla oficial del PRISMA 2020, que el tesista sube con los archivos del corpus. */
const PLANTILLA_PRISMA = 'https://acostaresearch.com/plantillas/PRISMA_2020_flow_diagram_new_SRs_v1.docx';

/**
 * Un resumen recortado para las listas, diciendo que lo está.
 *
 * Cortado sin aviso, Claude creía que la fuente traía solo eso y le pedía al
 * tesista abrir cada DOI y pegar el resumen (E2E de la revisión, 6-nov-2026).
 */
function resumenCorto(texto, largo = 400) {
  const t = String(texto ?? '');
  return t.length > largo
    ? `${t.slice(0, largo)}… [recortado aquí: el resumen sigue, no es que falte. Una vez ` +
        'guardada, léelo entero con "mis_fuentes" y "detalle": true ANTES de citarla solo por el ' +
        'título o de decir que solo tienes el resumen recortado]'
    : t;
}

/**
 * `fromJsonSchema` con memoria: el mismo esquema, el mismo objeto.
 *
 * El SDK compila cada esquema con UN ajv para todo el proceso, y ajv guarda lo
 * compilado en una caché indexada por el objeto, que no se vacía nunca. Como
 * `construirServidor` corre en cada petición, un `fromJsonSchema({...})` escrito
 * dentro estrenaba objeto cada vez y la caché crecía sin fin: unos 70 MB por
 * hora, hasta que el backend murió sin memoria el 21-dic-2026 tras dos días
 * encendido. Indexado por el contenido, cada esquema distinto se compila una
 * vez (los que cambian, cambian por el tipo de trabajo: son un puñado).
 */
const esquemasHechos = new Map();

function fromJsonSchema(esquema) {
  const clave = JSON.stringify(esquema);
  let hecho = esquemasHechos.get(clave);
  if (!hecho) {
    hecho = esquemaDelSdk(esquema);
    esquemasHechos.set(clave, hecho);
  }
  return hecho;
}

const SIN_ARGUMENTOS = fromJsonSchema({ type: 'object', properties: {}, additionalProperties: false });

/**
 * ChatGPT buscaba las fuentes en la web y después no podía citarlas: una página
 * no da clave, y al guardar las citas se quedaban fuera las que había prometido.
 */
const SIN_BUSCAR_EN_LA_WEB =
  'NO BUSQUES FUENTES EN LA WEB ni en el buscador del chat: lo que sale de ahí no tiene clave y no ' +
  'se puede citar en su documento. Busca solo con las herramientas de este conector. LO QUE NO ' +
  'TIENE DOI LO GUARDAS TÚ con "anadir_a_mis_fuentes", nunca lo mandes a escribir la ficha en la ' +
  'web: un libro, en "isbns"; una tesis peruana, con "buscar_tesis_peruanas" y sus id en ' +
  '"repositorio"; otra tesis de repositorio, un informe o una norma que salió en una ' +
  'búsqueda o que abriste, en "sinDoi" con su dirección; un material que solo tiene él (el ' +
  'manual o el PPT de su curso, un PDF suyo), pídele que lo ADJUNTE EN EL CHAT, copia los datos ' +
  'del propio archivo y guárdalo en "sinDoi". Después sale con su clave. NUNCA le ofrezcas una ' +
  'fuente que no puedas citar. ';

/**
 * El Word subido sale siempre con su propio formato; la plantilla solo la lleva
 * el Word del método. Quien subió su avance de informe «para que me lo dejes
 * completo y con la plantilla» recibió su mismo Word con las citas, sin la
 * plantilla, y el asistente le pidió adjuntarla en el chat. Al subirlo, sus
 * capítulos pasan también a sus fases (`avance.service.tambienComoAvance`).
 */
const COMPLETAR_EN_LAS_FASES =
  'SI QUIERE QUE LE COMPLETES EL TRABAJO —«dame el informe completo», «sigue con mi avance», ' +
  '«termina mi tesis»— O QUE SALGA CON SU PLANTILLA O FORMATO, NO trabajes sobre el documento ' +
  'subido: al subirlo, sus capítulos pasaron también a sus fases. Léelos con "ver_capitulo" ' +
  '("texto": true), complétalos y cítalos, guárdalos con "guardar_capitulo" y dale el Word del ' +
  'método con "enlace_del_word": es el ÚNICO que sale con la plantilla de "formato_de_la_universidad" ' +
  'y con la portada llenada. El documento subido sale SIEMPRE con su propio formato, sin la ' +
  'plantilla: sirve para citarlo o humanizarlo tal cual. NUNCA le pidas que adjunte la plantilla ' +
  'ni el Word en el chat, ni le armes tú otro documento. ';

/**
 * Cómo bajar la similitud con el reporte subido. Sale de la skill
 * bajar-similitud: lo que no se negocia (las citas textuales) y la doble
 * restricción (alejarse de la fuente sin caer en prosa de modelo).
 */
/**
 * Lo que no se puede reescribir de un párrafo marcado por el reporte de
 * similitud, para que el control de `project.similitud-exigente` no lo cuente.
 */
const CAMPO_INTOCABLES = {
  type: 'array',
  maxItems: 12,
  items: { type: 'string', minLength: 3, maxLength: 400 },
  description:
    'Solo al bajar la similitud: los tramos de este párrafo que de verdad tienen que quedar tal cual (el título ' +
    'de una tesis que la guía exige citar entero). Copiados igual que en el texto. Las cifras, las fechas y lo ' +
    'que va entre comillas ya no cuentan. Un nombre de institución o de norma NO va aquí: se abrevia o se reordena.',
};

const CAMPO_MATERIAL = {
  type: 'array',
  minItems: 1,
  maxItems: 6,
  description:
    'Solo si el tesista aprobó en el chat ESTE párrafo con datos que no estaban en su Word. De dónde sale cada uno.',
  items: {
    type: 'object',
    properties: {
      tipo: { type: 'string', enum: ['caso', 'fuente'], description: '"caso": lo contó él. "fuente": una publicación.' },
      origen: {
        type: 'string',
        minLength: 3,
        maxLength: 400,
        description: 'En "fuente", autores, año y su clave [AR…], DOI o enlace. En "caso", qué es y quién lo contó.',
      },
      datos: { type: 'string', minLength: 3, maxLength: 1500, description: 'Los datos usados, con sus cifras iguales que en el párrafo.' },
    },
    required: ['tipo', 'origen', 'datos'],
    additionalProperties: false,
  },
};

const REGLAS_DE_SIMILITUD = [
  'CÓMO BAJAR LA SIMILITUD CON EL REPORTE. Ya pidió bajarla: trabaja tanda a tanda sin enseñarle cada ' +
    'párrafo, salvo lo que haya que consultarle.',
  'META: MENOS DEL 5 %. Si el tesista dijo en esta conversación un porcentaje («menos del 15 %», «bajo ' +
    '10»), esa es la meta. Si no dijo ninguno, la meta es menos del 5 %: NO le preguntes cuánto quiere ni ' +
    'le anuncies la meta, trabaja con ese rigor. Con esa meta se reescribe TODO párrafo marcado que sea ' +
    'reescribible, también los de poco %, y cada uno a fondo, nunca con retoques de palabras sueltas.',
  '0. Antes de reescribir: si pasa del 80 % y la fuente principal son trabajos de estudiantes de SU ' +
    'universidad, es su propia entrega anterior (autocoincidencia): no reescribas, dile que pida excluirla. ' +
    'Si el reporte no es de la cuenta de su universidad, avísale de que el número que cuenta puede ser otro.',
  '1. Clasifica cada párrafo antes de tocarlo: INTOCABLE (cita textual entre comillas, definición normada, ' +
    'nombre de variable, de instrumento o de institución, y las aperturas que hacen de rótulo y busca el ' +
    'asesor: «La justificación teórica…», «En el ámbito internacional…»), ESTRUCTURAL (enunciados del problema, objetivos e hipótesis: se ' +
    'varían solo con permiso de su asesor) o REESCRIBIBLE. Lo que no se toca pásalo en ' +
    '"saltar" para que no vuelva a salir.',
  '1b. El permiso para lo ESTRUCTURAL se pide UNA vez, al final, cuando ya no quede otra cosa, y con ' +
    'estas palabras (cambia solo el número): «Turnitin todavía marca 4 frases de tus preguntas y objetivos ' +
    'de investigación. Puedo cambiar cómo están escritas sin cambiar lo que dicen, pero tu asesor podría ' +
    'notar la diferencia. ¿Las cambio?». Opciones: «Sí, cámbialas sin cambiar lo que dicen» · «No, déjalas ' +
    'igual» · «Primero le pregunto a mi asesor». Sin el % de cada párrafo ni «enunciado», «matriz» o ' +
    '«reescribible».',
  '2. Nunca parafrasees una cita textual para que deje de coincidir. Si un tramo parece copiado sin comillas, ' +
    'pregúntale si es textual: si lo es, va entre comillas y con página, aunque la coincidencia suba.',
  '3. En lo reescribible cambia la ESTRUCTURA, no palabras sueltas: el orden de la oración, el sujeto, dónde ' +
    'va la cita, dónde se corta. Los términos técnicos se quedan como están. UNA SOLA PASADA A FONDO: lo ' +
    'que guardes no vuelve a salir hasta otro reporte, así que deja cada párrafo terminado la primera vez, ' +
    'empezando por los de más %; con 60 % o más, reescríbelo entero.',
  '3a. [Turnitin halló: «…»] al principio de cada párrafo son las frases que Turnitin encontró en sus fuentes: ' +
    'NINGUNA puede volver a salir con 4 palabras seguidas, tampoco los nombres de instituciones, casos o normas. ' +
    'Abrevia o reordena: «la Corte IDH» o «la Corte» en vez de «la Corte Interamericana de Derechos Humanos», ' +
    '«el art. 146.2 de la Constitución» en vez de «el numeral 2 del artículo 146 de la Constitución Política del ' +
    'Perú», «la USAT» o «una universidad de Chiclayo» en vez del nombre entero, y el objetivo o la conclusión de un ' +
    'antecedente contados con tus palabras, nunca con las de su autor. Escríbelos así DESDE LA PRIMERA VEZ.',
  '3b. EL SERVIDOR LO MIDE y rechaza el párrafo marcado que repita lo hallado por Turnitin (4 o más palabras ' +
    'seguidas), que deje 6 o más palabras seguidas iguales al original o que conserve más del 20 % de sus grupos ' +
    'de 4 palabras. No cuentan las cifras, las fechas, lo que va entre comillas, las citas (Autor, año) ni lo que ' +
    'pases en "intocables" de ese párrafo: solo lo que de verdad no puede cambiar, como el título de una tesis ' +
    'que la guía exige citar entero. UN TRAMO INTOCABLE NO SALVA EL PÁRRAFO: reescribe todo lo demás a su ' +
    'alrededor. Si lo rechaza, rehazlo desde cero con otra estructura; no cambies dos palabras y lo vuelvas a mandar.',
  '3c. Para tramos cortos: reordena enumeraciones cuyo orden no importa, usa el sinónimo que el propio ' +
    'documento ya usa (nunca en título, objetivos, hipótesis, variables ni definiciones) y pasa «sustantivo ' +
    'de…» a verbo. No cambies un enunciado por otra fórmula común del campo («se relaciona de forma ' +
    'positiva y significativa con…»): nombra la variable completa una vez por párrafo y luego «esa ' +
    'variable», «ambas variables». Relee lo tuyo: si cae en una frase hecha, rehazla.',
  '4. Sin patrones de IA: nada de vocabulario culto, gerundios colgados, «no es X, sino Y», cierres que ' +
    'resumen ni la misma apertura en cada párrafo. Si viene la VOZ DEL AUTOR, imítala.',
  '5. No se tocan cifras, años, autores, claves [AR…] ni [FALTA FUENTE]. No añadas ni quites ideas.',
  '6. Relación, no causa: «se relaciona» o «se asocia» no pasan a «influye», «incide» o «determina», ni ' +
    'entran «incremento» o «mejora» que el original no dice. No dejes un capítulo más corto de lo que pide ' +
    'su guía ni el resumen por encima de su tope de palabras. Rótulos sin negrita y pretéritos con tilde ' +
    '(«concluyó», «determinó»); con dos autoras, nunca «el investigador».',
  'RITMO: guarda cada tanda y vuelve a llamar hasta que no quede nada. Al final: "enlace_del_word" y un ' +
    'informe breve: qué se reescribió, qué quedó intocable o estructural, y las palancas que no son ' +
    'reescribir (excluir coincidencias pequeñas, la bibliografía y el texto citado; y avisar de la ' +
    'autocoincidencia si ya entregó una versión antes). Añade lo que tiene que hacer él en su Word final, ' +
    'porque el servidor no borra párrafos: quitar un párrafo duplicado, si lo autoriza; fichas de ' +
    'validación y constancias firmadas como imagen; tablas copiadas de plantilla; letra blanca que da la ' +
    'alerta «Texto oculto». Si su universidad mide IA, recomiéndale el humanizador y volver a pasar por ' +
    'Turnitin. Dile que mida el documento completo, como lo mide su universidad, y que si cambia algo ' +
    'después vuelva a medir. No prometas ningún porcentaje.',
].join(N);

/**
 * Lo que recibe una skill que redacta, en su primer tramo: escribir de entrada
 * sin los moldes que después hay que humanizar. La auditoría la hace el servidor
 * al guardar (ver `redaccion.avisosDeRedaccion`), no Claude en el chat.
 */
const REGLAS_DE_REDACCION = [
  'REDACTAR SIN QUE SUENE A IA. El servidor lo revisa al guardar: NO imprimas auditorías de patrones ni ' +
    'métricas en el chat, aunque la skill lo pida.',
  '- Escribe llano, con las palabras del tesista. Si abajo viene su VOZ, imítala: su largo de oración, sus ' +
    'conectores, su vocabulario.',
  '- Varía la forma entre párrafos parecidos. En antecedentes, no abras todos con «Apellido (año) se ' +
    'propuso…»: unos empiezan por el hallazgo, otros por el contexto o el método, y no todos llevan sus ' +
    'partes en el mismo orden ni miden lo mismo. Lo mismo en bases teóricas y dimensiones.',
  '- Evita: vocabulario de modelo (crucial, fundamental, dogmático, estriba, «juega un papel», «cabe ' +
    'destacar», «en estrecha relación»), gerundios colgados, «no es X, sino Y», cierres «En conjunto…» ' +
    'y rayas (—).',
  '- Al guardar con "guardar_capitulo" llegan AVISOS DE REDACCIÓN: corrige esos párrafos con ' +
    '"reescribir_parrafos" antes de darle el Word.',
].join(N);

/**
 * Cómo humanizar, en lo mínimo.
 *
 * Sale de humanizar a mano un capítulo marcado al 86 % (28-sep-2026): lo que
 * funcionó fue reescribir desde la idea con la voz del autor, y lo que delataba
 * era el vocabulario culto y un mismo molde de apertura y cierre en todo el
 * capítulo. Lo que se puede contar (oraciones que siguen iguales, muletillas,
 * rayas) lo cuenta el servidor al guardar.
 *
 * Desde el 5-dic-2026 sigue la skill 4.4: receta de la 4.3 y modo de revisión
 * elegido por el tesista, sin pedir el reporte de IA de Turnitin.
 *
 * Desde el 5-dic-2026 (4.4.1) lleva también los rótulos del evaluador y lo que
 * observaron los asesores (relación y no causa, autores, tope del resumen).
 *
 * Desde el 9-dic-2026 (4.5), las zonas que las hojas testigo encontraron
 * marcadas tras la receta (regla 8) y la cuenta entre bloques, para llegar a
 * 0 % en la primera pasada.
 */
const CABECERA_DE_HUMANIZAR =
  'CÓMO HUMANIZAR. Bloques de hasta 10 párrafos, con el modo que eligió el tesista: revisar cada bloque ' +
    '(ANTES y AHORA, guarda solo lo que apruebe); revisar solo el primero y luego guardar seguido; o ' +
    'hacerlo todo y mostrar resumen y Word al final. Puede cambiar de modo en cualquier momento. Al ' +
    'empezar con un Word subido, confírmale una vez que trabajas con ese (o que suba otro con el enlace de ' +
    '"subir_mi_documento").';

/** La receta, sin la cabecera de los bloques: vale igual con el reporte de IA. */
const RECETA_DE_HUMANIZAR = [
  '1. Reescribe el párrafo ENTERO, DESDE LA IDEA y UNA SOLA VEZ: qué afirma y en otro orden, ' +
    'el cuerpo también. Ninguna oración puede quedar igual; cambiar una palabra suelta no es reescribir. ' +
    'Salvo las remisiones cortas a tablas y figuras («En la tabla 1 se observan los resultados»), que ' +
    'pueden quedar como estaban.',
  '2. FUNDE oraciones (media de 30 a 37 palabras, largos desiguales); NUNCA partas en frases cortas. ' +
    'Evita rachas de tres o más oraciones de 40 palabras o más, y ninguna pasa de unas 55. Mismo largo ' +
    'de párrafo, sin resumir. ' +
    'Imita la VOZ DEL AUTOR: sus conectores y palabras corrientes, sin subir el registro.',
  '3. Quita: generalizaciones con «Cuando…/Si…» (bájalas al caso); valoraciones como fundamental, ' +
    'esencial o clave; «permite»; «…, lo que / lo cual» tras coma; series de tres (salvo listas de datos); ' +
    'gerundio tras coma; dos puntos de bisagra; conector abriendo oración. El relleno se borra aunque sea ' +
    'del autor, sin sustituto. Quita vocabulario de modelo, anuncios y cierres de importancia.',
  '4. No metas rayas (— ni –), metáforas, palabras cultas, errores a propósito ni sujetos que el autor ' +
    'no nombró. Evita el mismo molde o muletilla entre párrafos y los arranques «Según Autor (año),», ' +
    'salvo si la guía los exige. Termina en la última idea real o el dato, sin una conclusión tuya.',
  '5. No se tocan: cifras, años, autores, números de leyes y casaciones, lo que va entre comillas y las ' +
    'marcas [AR…] y [FALTA FUENTE]. Cifras escritas IGUAL que el autor: «70.8» no pasa a «70,8». ' +
    'No añadas ni quites ideas. Conserva el tiempo verbal. Un párrafo sale como un párrafo.',
  '6. Si una oración del original no se entiende, conserva su sentido lo más literal que puedas y ' +
    'apúntala para el informe final. Corrige las faltas evidentes del original. Relee lo tuyo: cada ' +
    'oración tiene que entenderse sola y concordar («se observaron los resultados», nunca «se vio los ' +
    'resultados»), y la remisión a la tabla o figura se conserva.',
  '7. Los rótulos que busca el evaluador se copian tal cual al inicio de su párrafo y solo se reescribe lo ' +
    'que sigue: «En el contexto internacional / nacional / local…», «Como diagnóstico…», «La justificación ' +
    'teórica / práctica / metodológica…», «Definición conceptual», «Definición operacional», el nombre de ' +
    'cada parte de la metodología («El diseño…», «La población…», «La muestra…») y el esqueleto que dio el ' +
    'docente. Van sin negrita. Relación, no causa: «se relaciona» no pasa a «influye», «incide» o ' +
    '«determina». Con dos autoras, nunca «el investigador». Pretéritos con tilde. El resumen no pasa del ' +
    'tope de su guía. Lo que esté mal y no puedas cambiar («p = 0,000», una cita sin referencia) va en el ' +
    'informe final.',
  '8. Lo que siguió marcado tras una buena reescritura, escríbelo así desde la primera pasada: en la ' +
    'discusión y los resultados, las cifras dentro de la oración del hallazgo, nunca como remate aparte de ' +
    'coeficientes ni con «demostró un efecto directo y significativo»; el cierre de cada antecedente, llano ' +
    '(quién, dónde, con quiénes, qué halló), con su Rho o su prueba dentro de lo que halló; la metodología y ' +
    'la búsqueda de una revisión (muestra, supuestos, criterios, validez, bases y descriptores) contando lo ' +
    'que se hizo en este estudio, en registro formal; las conclusiones sin el mismo esqueleto y apoyadas en ' +
    'el dato de su objetivo; las recomendaciones sin copiar las conclusiones (quién, qué, dónde); un ' +
    'concepto de la problemática unido al caso, no como definición de manual. Nunca añadas ejemplos que el ' +
    'autor no puso.',
  'METODOLOGÍA (diseño, población y muestra, instrumento, procesamiento, ética): es lo que Turnitin sigue ' +
    'contando como IA aunque lo demás salga limpio (de «*%» a 0 % al cambiarla, 10-dic-2026). No la escribas ' +
    'definiendo («La investigación fue aplicada porque…», «Se adoptó un enfoque cuantitativo, pues…»): ' +
    'después del rótulo, cuenta lo que se hizo en ESTE caso, con los nombres, el lugar y las cifras que ya trae ' +
    'el documento, y deja el término técnico al final o entre paréntesis («En la ferretería no se cambió nada; ' +
    'solo se midió, una vez, lo que ya pasaba (diseño no experimental, transversal y correlacional)»). Nada de ' +
    '«las respuestas se codificaron y se ingresaron en una base de datos», «se calcularon frecuencias y ' +
    'porcentajes», «se protegió la confidencialidad»: di para qué sirvió cada paso en este estudio. Oraciones ' +
    'largas encadenadas con «ya que», «así que», «para que». No inventes datos que no estén en el documento.',
  'ENTRE BLOQUES: anota con qué palabras abriste cada párrafo y qué enlaces usaste; en el bloque siguiente ' +
    'no repitas esa apertura ni pongas el mismo enlace en más de dos o tres párrafos del documento. Antes ' +
    'del Word, repaso de conjunto: lo que aún se repita en todo el documento (la misma apertura en tres o ' +
    'más párrafos, el mismo cierre en una serie) se cambia solo en esa pieza. Guardar seguido no es ir ' +
    'rápido: cada bloque lleva la misma reescritura y relectura. Lo que no resaltó el primer reporte de un ' +
    'texto escrito con IA no cuenta como limpio. Las celdas de tabla con prosa larga también cuentan para ' +
    'la IA y no pasan por aquí: avísalo en el informe.',
  'RITMO: relee el bloque entero antes de guardarlo, aunque no lo enseñes. Si eligió guardar seguido, ' +
    'no pidas más aprobaciones: una línea por bloque («Bloque 3: 10 párrafos guardados, quedan 24»), con ' +
    'las cifras reales del servidor. Los no guardados vuelven a salir. Rehaz lo rechazado o con aviso de ' +
    'oraciones idénticas, de vocabulario o de metodología de manual, y cambia las muletillas que te señale. Al terminar, comprueba ' +
    'rótulos, cifras y claves, y da "enlace_del_word" y un informe breve. No prometas ningún porcentaje.',
];
const REGLAS_DE_HUMANIZAR = [CABECERA_DE_HUMANIZAR, ...RECETA_DE_HUMANIZAR].join(N);

/**
 * Con el reporte de IA de Turnitin o de Huella IA (11-dic-2026, a pedido del
 * dueño): solo lo marcado y DE UNA VEZ, sin bloques ni aprobación. La receta es
 * la misma, menos el ritmo de los bloques (el último punto).
 */
const REGLAS_DEL_REPORTE_IA = [
  'CON SU REPORTE DE IA. Solo se reescriben los párrafos que el reporte marcó; lo que salió limpio NO se ' +
    'toca. Se hace DE UNA VEZ: no preguntes el modo ni pidas aprobación por bloques. Reescríbelos todos, ' +
    'relee cada uno antes de mandarlo y guárdalos seguidos, de unos 10 en cada llamada. Un párrafo marcado que ya ' +
    'estaba humanizado se reescribe otra vez desde la idea, distinto a como está, con esta misma receta: ' +
    'nada de partir en frases cortas. Rehaz lo rechazado o con aviso, sin preguntar.',
  ...RECETA_DE_HUMANIZAR.slice(0, -1),
  'AL TERMINAR: comprueba rótulos, cifras y claves, dale su Word con "enlace_del_word" y un informe breve ' +
    '(cuántos párrafos, qué cambió, qué no se tocó). Que lo pase otra vez por Turnitin o por Huella IA y, si ' +
    'algo sigue marcado, suba el reporte nuevo por el enlace de "subir_mi_documento". No prometas ningún ' +
    'porcentaje.',
].join(N);

/**
 * Lo que ChatGPT mete por su cuenta al humanizar (prueba del 9-dic-2026, mismo
 * Word que con Claude): 12 punto y coma donde el autor tenía 1, siete cierres
 * «…, resultado que…», las recomendaciones con su «Se recomienda» de siempre y
 * un 10 % menos de texto. Y no rehacía lo que el servidor le avisaba. Solo se
 * le manda a ChatGPT; con él esos moldes se rechazan al guardar.
 */
const REGLAS_PARA_CHATGPT = [
  'ADEMÁS, EN ESTE ASISTENTE (el servidor RECHAZA el párrafo que no las cumpla, y lo rechazado no se ' +
    'guarda: rehazlo y vuelve a mandarlo, no se lo expliques al tesista como algo justificado):',
  '· Punto y coma: como mucho uno cada tres párrafos. Une las ideas con punto y seguido o con «y», ' +
    '«pero», «porque».',
  '· Nada de rematar con «…, resultado que…», «…, dato que…», «…, aporte que…», «…, situación que…».',
  '· Tampoco partas la idea en una oración aparte (ni tras punto y coma) que solo comenta la anterior ' +
    '(«Esta medida responde…», «Ambos valores reflejan…», «…; esta distribución muestra…»): el comentario ' +
    'va dentro de la oración del dato.',
  '· Nada de arranques de manual de metodología, dos en un párrafo se rechazan: «Para recopilar los datos ' +
    'se utilizó…», «Respecto a…», «En cuanto a…», «Una vez recogidas…», «Asimismo», «Debido a que». Empieza ' +
    'por quién o qué hizo algo («Tres expertos revisaron…»).',
  '· Un párrafo YA HUMANIZADO sin aviso no se vuelve a pulir (se rechaza): otra pasada sobre texto limpio ' +
    'sube la IA. Solo se rehace lo que salió con aviso o lo que el tesista resaltó en rojo.',
  '· Mismo largo que el original: no resumas ni quites detalles (rechazo si queda un 25 % más corto).',
  '· Conclusiones y recomendaciones: ninguna empieza como en el original («Se recomienda a los…»); di ' +
    'quién hace qué y cómo, sin volver a contar el resultado.',
  '· Fuera: relleno de cierre («sostenible e integral», «cada vez más competitivo y cambiante», «de forma ' +
    'integral»), la explicación del coeficiente («de -1 a +1», «cercanos a 1»: se puede quitar, sus cifras ' +
    'no cuentan) y el «…confirma la hipótesis» después de haber dado el dato.',
].join(N);

/**
 * Otra pasada sobre lo ya humanizado («humanízalo más»). Sin esto, con todo
 * humanizado, el asistente no recibía las reglas y en una conversación nueva
 * reescribía con su propia receta (frases cortas, «Por ello»): en la prueba del
 * 8-dic-2026 un Word que Turnitin daba 0 % pasó a 62 %. Va con las reglas.
 */
function reglasDeOtraPasada({ leer, guardar, cliente = 'otro' }) {
  // En ChatGPT la pasada completa sobre un «*%» lo subió a 26 % (G3, 10-dic-2026), y el servidor
  // le rechaza los párrafos ya humanizados que no tienen nada que corregir.
  const asterisco =
    cliente === 'chatgpt'
      ? '· «*%» (con asterisco): es entre 1 % y 19 % y Turnitin no resalta nada. NO hagas una pasada ' +
        'completa: en este asistente subió la IA y los párrafos limpios se rechazan. Rehaz solo los que ' +
        `salgan con aviso en ${leer}; si quiere más, que resalte en rojo los párrafos que le preocupen, lo ` +
        'suba por el enlace de "subir_mi_documento" y trabajas solo eso con "ver_lo_marcado" ("rojo"). '
      : '· «*%» (con asterisco): es entre 1 % y 19 % y Turnitin no resalta nada. NO es un buen resultado: la ' +
        'meta es 0 %. Haz una pasada completa con estas reglas. ';
  return (
    'SI PIDE OTRA PASADA sobre lo ya humanizado («humanízalo más», «sigue saliendo IA»): ANTES pregúntale, ' +
    'con opciones para tocar, qué le dio el reporte de IA de Turnitin del Word que le diste. ' +
    '· 0 %: ya está. Recomiéndale NO volver a pasarlo: cada pasada de más lo aleja de su voz y puede SUBIR ' +
    'la IA. Solo si insiste después de saberlo, haz la pasada con estas reglas. ' +
    asterisco +
    '· Un número (20 % o más): que suba su reporte de IA en PDF (el de Turnitin o el de Huella IA) por el ' +
    'enlace de "subir_mi_documento" y trabajas solo lo marcado, de una vez, con "ver_lo_marcado" ("ia"). Si ' +
    'no tiene el PDF, que resalte en rojo esos párrafos ENTEROS en su Word, lo suba por el mismo enlace y ' +
    'trabajas solo eso con "ver_lo_marcado" ("rojo"). ' +
    `CÓMO SE HACE LA PASADA: léelo con ${leer} (lo humanizado sale con su texto nuevo), reescribe cada ` +
    `párrafo desde ESE texto con las reglas de abajo, por bloques de hasta 10, y guarda con ${guardar}. ` +
    '«Más a fondo» NO es otra receta: nada de partir en frases cortas ni alternar cortas y largas, nada de ' +
    '«Por ello», «No se trata de…», «Conviene» ni dos puntos de bisagra. Eso es lo que sube la IA.' +
    `${N}${N}${REGLAS_DE_HUMANIZAR}`
  );
}

/**
 * Lo que el tesista resaltó en rojo en su Word: su reporte hecho a mano. Van
 * delante de las reglas del reporte, que valen igual para lo rojo.
 */
const REGLAS_DEL_ROJO =
  'LO RESALTADO EN ROJO. Si un párrafo tiene rojo, aunque sea parcial (la línea dice «en rojo SOLO: ' +
  '«…»»), reescribe el párrafo ENTERO desde la idea, no solo el tramo marcado. Donde dice «todo en rojo», ' +
  'también se reescribe entero. Los párrafos sin nada de rojo NO se tocan. Lo amarillo, escrito por el ' +
  'tesista, tampoco se toca. Manda cada párrafo nuevo completo. Las reglas de abajo valen igual.';

/**
 * La pregunta «¿Trabajo con ese Word?» sale una sola vez por documento. Se
 * recuerda en memoria unas horas: si el servidor se reinicia, a lo sumo se
 * pregunta otra vez. Quien contestó que no, sube otro Word y no vuelve aquí.
 */
const PREGUNTADOS = new Map();
const PREGUNTA_VALE_MS = 6 * 60 * 60 * 1000;
function yaSePregunto(userId, productCode, nombre) {
  const clave = `${userId}|${productCode}|${nombre ?? ''}`;
  const ahora = Date.now();
  for (const [k, t] of PREGUNTADOS) if (ahora - t > PREGUNTA_VALE_MS) PREGUNTADOS.delete(k);
  if (PREGUNTADOS.has(clave)) return true;
  PREGUNTADOS.set(clave, ahora);
  return false;
}

/** «16 de septiembre de 2026», para que el tesista reconozca qué versión subió. */
const fechaCorta = (iso) =>
  iso
    ? new Date(iso).toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Lima' })
    : 'fecha desconocida';

const { ESQUEMA_TESIS_PERUANAS, ESQUEMA_FUENTES, ESQUEMA_ANADIR_REVISION, ESQUEMA_MIS_FUENTES, ESQUEMA_BOLA, ESQUEMA_LITERATURA, ESQUEMA_SCOPUS, ESQUEMA_GUARDAR_SCOPUS, ESQUEMA_CORPUS, ESQUEMA_REVISTA, GUARDAR_AVANCE, ESQUEMA_GUARDAR_AVANCE, ESQUEMA_GUARDAR_AVANCE_TSP, ESQUEMA_GUARDAR_AVANCE_LIBRO, ESQUEMA_GUARDAR_AVANCE_INFORME, GUARDAR_CAPITULO, ESQUEMA_GUARDAR_CAPITULO, ESQUEMA_GUARDAR_CAPITULO_INFORME, ESQUEMA_GUARDAR_ANALISIS, ESQUEMA_VER_ANALISIS, ESQUEMA_TRABAJAR_EN_R, ESQUEMA_VER_CAPITULO, ESQUEMA_REVISAR_EVIDENCIA, ESQUEMA_VERIFICAR_CITAS, ESQUEMA_REDACTAR, ESQUEMA_GUARDAR_AVANCE_DOCENTE, ESQUEMA_GUARDAR_CAPITULO_DOCENTE, ESQUEMA_VER_CAPITULO_DOCENTE } = require('./mcp.esquemas');

const NOMBRE_SERVIDOR = 'acosta-research-tesis';
const VERSION_SERVIDOR = '1.0.0';

/**
 * Hilo de entrega de una licencia. Guarda por qué tramo va, de modo que el
 * asistente pueda pedir «el siguiente» sin llevar él la cuenta.
 */
async function sesionDeEntrega(licenseId, clientKey, skillCode) {
  const clave = clientKey || 'principal';
  const existente = await prisma.mcpSession.findUnique({
    where: { licenseId_clientKey: { licenseId, clientKey: clave } },
  });

  // Cambiar de capítulo reinicia la cuenta: los tramos son de cada uno.
  if (existente && existente.skillCode === skillCode) return existente;

  if (existente) {
    return prisma.mcpSession.update({
      where: { id: existente.id },
      data: { skillCode, lastSection: 0 },
    });
  }

  return prisma.mcpSession.create({
    data: { licenseId, clientKey: clave, skillCode, messages: '[]', lastSection: 0 },
  });
}

function guardarTramo(sessionId, skillCode, numero) {
  return prisma.mcpSession.update({
    where: { id: sessionId },
    data: { skillCode, lastSection: numero, turns: { increment: 1 } },
  });
}

/** Respuesta de texto plano, que es lo que el cliente sabe mostrar siempre. */
function texto(contenido) {
  return { content: [{ type: 'text', text: contenido }] };
}

/**
 * La primera línea de una búsqueda abierta que salió por Crossref, o nada.
 *
 * Crossref es el respaldo de OpenAlex y no acota por país ni por idioma. Si el
 * tesista pidió antecedentes peruanos, la lista NO lo es, y el asistente tiene
 * que saberlo antes de presentarla.
 */
function avisoDeCrossref(origen, filtrosSinAplicar = []) {
  if (origen !== 'crossref') return '';
  const sinFiltro =
    filtrosSinAplicar.length > 0
      ? ` Y NO SE PUDO ACOTAR POR ${filtrosSinAplicar.join(' NI POR ').toUpperCase()}: no presentes ` +
        'estas fuentes como si lo estuvieran; revisa en cada una de dónde es antes de decirlo.'
      : '';
  return (
    'OpenAlex no respondía, así que esta búsqueda salió por Crossref, el registro de los DOI. ' +
    `No trae si hay PDF gratis ni el idioma.${sinFiltro}${N}${N}`
  );
}

/**
 * Construye el servidor MCP para UNA licencia concreta.
 *
 * Se crea uno por petición y muere con ella: así la licencia queda cerrada
 * dentro de las herramientas y no hay forma de que una petición acabe
 * respondiendo con los datos de otro comprador.
 */
/**
 * Las herramientas de un docente que planifica sus sesiones (perfil DOCENTE).
 *
 * Las de investigación —fuentes, literatura, Scopus, Zotero, R, cualitativo,
 * Turnitin, humanizar, el repaso de tesis— no le sirven, y una herramienta que
 * Claude ve la acaba usando: buscaría literatura para una sesión de clase. Se
 * filtra al registrar, en un solo sitio, y así ninguna de las herramientas de
 * los demás productos se toca. Son las que nombran las skills de
 * `skills/sesiones-superior/`.
 */
const HERRAMIENTAS_DOCENTE = new Set([
  'listar_capitulos',
  'estado_licencia',
  'mi_proyecto',
  'elegir_proyecto',
  'ver_capitulo',
  'guardar_avance',
  'guardar_capitulo',
  'reescribir_parrafos',
  'continuar',
  'redactar',
  'formato_de_la_universidad',
  'material_del_curso',
  'enlace_del_word',
]);

function construirServidor(licencia, { cliente = 'otro' } = {}) {
  const esDocente = perfilDe(licencia.productCode).tipo === 'docente';
  const server = new McpServer(
    { name: NOMBRE_SERVIDOR, version: VERSION_SERVIDOR },
    { instructions: esDocente ? INSTRUCCIONES_DEL_SERVIDOR_DOCENTE : INSTRUCCIONES_DEL_SERVIDOR },
  );
  // Los envoltorios de `registerTool`: el primero que se pone queda por fuera al
  // llamar. Medida → guía → recordatorio → handler: así la medida ve lo que de
  // verdad sale (guía incluida) y "guia": true no llega al recordatorio ni al
  // handler. Por qué cada uno, en `mcp.medida` y `mcp.guias`.
  conMedida(server, { licencia, cliente });
  if (esDocente) {
    // El servidor es de esta licencia y de esta llamada: el filtro no alcanza a nadie más.
    const registrar = server.registerTool.bind(server);
    server.registerTool = (nombre, ...resto) =>
      HERRAMIENTAS_DOCENTE.has(nombre) ? registrar(nombre, ...resto) : undefined;
  }
  conGuias(server, licencia);

  // El recordatorio de guardar va en la respuesta de todas las herramientas, en
  // un solo sitio y sin tocar ninguna. Por qué, en `mcp.recordatorio`.
  {
    const registrar = server.registerTool.bind(server);
    server.registerTool = (nombre, config, manejador) =>
      registrar(nombre, config, async (...argumentos) =>
        recordatorio.conRecordatorio(nombre, await manejador(...argumentos), licencia),
      );
  }

  /**
   * Los enlaces, en la forma que entienda el asistente con el que se habla.
   *
   * Un enlace en Markdown se pulsa limpio en claude.ai y ChatGPT lo rompe. Todas
   * las herramientas que reparten enlaces pasan por aquí para no tener que
   * acordarse de ello una por una. El porqué, en `mcp.cliente` y `enlaceClic`.
   *
   * Y SE ACORTA SIEMPRE, sea cual sea el asistente. Al principio esto era solo
   * para ChatGPT, que entrega la dirección entera pero no la copia: la reescribe
   * y en 400 caracteres al azar se equivoca en uno. Se dejó a Claude con el
   * enlace largo porque allí el Markdown funciona, y funciona… hasta que el
   * modelo decide reescribir la línea en vez de copiarla. El 20-sep-2026 le
   * pasó dos veces en la misma conversación: al tesista le llegaron dos enlaces
   * con un carácter cambiado y dos veces «llegó incompleto o alterado».
   *
   * Ocho caracteres no se le tuercen a nadie, y el que menos escribe el modelo
   * es el que menos puede estropear. Ver `enlaceCorto.service`.
   *
   * Si acortar falla, `acortar` devuelve el enlace largo: una dirección fea es
   * mucho mejor que quedarse sin darle ninguna.
   */
  const darEnlace = async (args) => {
    const url = await enlaceCorto.acortar({
      destino: args.url,
      // Los dos tienen que vencer a la vez: un código vivo que lleve a un token
      // muerto le diría «llegó incompleto» a quien solo llegó tarde.
      minutos: args.minutos ?? MINUTOS_POR_DEFECTO,
      base: env.apiPublicUrl,
    });

    return enlaceClic({ ...args, url, cliente });
  };

  /**
   * Cómo se llama lo que está escribiendo este comprador.
   *
   * El servidor se construye por licencia, así que el producto se sabe aquí y
   * las herramientas pueden hablar en sus términos. Decirle «tu tesis» a quien
   * está escribiendo un artículo para una revista no es un detalle de estilo:
   * es el asistente demostrando que no sabe qué está haciendo, en la primera
   * frase.
   */
  const perfil = perfilDe(licencia.productCode);
  // Solo el artículo empírico verifica citas (ver `verificaCitas`).
  const conVerificacion = verificaCitas(licencia.productCode);

  // Un informe o una página sin DOI entra por "anadir_a_mis_fuentes" (sinDoi):
  // mandarlo a la web dejaba [FALTA FUENTE] en la Introducción del artículo
  // (E2E del 7-nov-2026), y en la tesis Claude las escribía a mano: ocho
  // fuentes oficiales (BCRP, MAAP, MINAM…) citadas en el texto no salían en las
  // referencias (30-nov-2026). Desde el 8-dic-2026 vale en todos los productos.
  const sinBuscarEnLaWeb = SIN_BUSCAR_EN_LA_WEB;
  const SU_OBRA = perfil.obra;

  /**
   * La Ficha de la Fase 1 del artículo o de la revisión, en Word y aparte.
   *
   * No va dentro del Word del artículo (`NUNCA_EN_EL_DOCUMENTO`). Sin esto, al
   * pedirla otra vez Claude daba el Word del artículo diciendo que la traía, y
   * luego la armaba él a mano (E2E de la revisión, 7-nov-2026). Devuelve el
   * enlace listo para el chat, o null si no hay Ficha o el motor no está.
   */
  const enlaceDeLaFicha = async () => {
    if (perfil.tipo !== 'articulo') return null;
    const codigo = esRevision(licencia.productCode)
      ? 'revision-fase0-tema-y-orientacion'
      : 'articulo-fase0-tema-y-orientacion';
    const leida = await projectService.textoDeCapitulo(licencia.user.id, licencia.productCode, codigo);
    if (!leida || leida.vacio) return null;
    const partes = [leida.texto];
    for (let parte = 2; parte <= (leida.partes ?? 1); parte += 1) {
      const otra = await projectService.textoDeCapitulo(licencia.user.id, licencia.productCode, codigo, { parte });
      if (otra?.texto) partes.push(otra.texto);
    }
    try {
      const { url, minutos } = await rService.fichaEnWord({
        userId: licencia.user.id,
        productCode: licencia.productCode,
        titulo: esRevision(licencia.productCode) ? 'Ficha de la revisión' : 'Ficha del artículo',
        texto: partes.join(N + N),
        archivo: 'FICHA.docx',
      });
      return darEnlace({ texto: 'Haz clic aquí para descargar tu Ficha en Word', url, minutos });
    } catch (error) {
      if (!(error instanceof MotorNoDisponible)) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo armar la Ficha en Word');
      }
      return null;
    }
  };

  /**
   * La Matriz de Estrategia del artículo empírico (Fase 1), en Excel y aparte.
   *
   * La armaba Claude con el script de la skill, que por el conector no existe:
   * lo reescribía en claude.ai, el archivo se quedaba en ese chat y en ChatGPT
   * o Grok no salía (E2E del 7-nov-2026). Sale de lo guardado: una hoja por
   * título «##» con su tabla. Null si no hay Matriz o no hay dónde guardarla.
   */
  const enlaceDeLaMatriz = async () => {
    if (perfil.tipo !== 'articulo' || esRevision(licencia.productCode)) return null;
    const codigo = 'articulo-fase1-matriz-de-estrategia';
    const leida = await projectService.textoDeCapitulo(licencia.user.id, licencia.productCode, codigo);
    if (!leida || leida.vacio) return null;
    const partes = [leida.texto];
    for (let parte = 2; parte <= (leida.partes ?? 1); parte += 1) {
      const otra = await projectService.textoDeCapitulo(licencia.user.id, licencia.productCode, codigo, { parte });
      if (otra?.texto) partes.push(otra.texto);
    }
    const hojas = libroXlsx.hojasDeMarkdown(partes.join(N + N));
    if (hojas.length === 0) return null;
    try {
      const { url, minutos } = await rService.libroEnExcel({
        userId: licencia.user.id,
        productCode: licencia.productCode,
        hojas,
        archivo: 'MATRIZ.xlsx',
      });
      return darEnlace({ texto: 'Haz clic aquí para descargar tu Matriz en Excel', url, minutos });
    } catch (error) {
      if (!(error instanceof MotorNoDisponible)) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo armar la Matriz en Excel');
      }
      return null;
    }
  };

  /**
   * La matriz de trazabilidad de las citas (qué fuente sostiene qué frase y si
   * el autor la leyó), en Excel. Sale de lo que guarda "verificar_citas", así
   * que no se pierde al cambiar de chat. Null si no hay citas o no hay dónde.
   */
  const enlaceDeLaTrazabilidad = async (items = null) => {
    if (!conVerificacion) return null;
    let lista = items;
    if (lista === null) {
      const r = await projectService
        .verificarCitas(licencia.user.id, licencia.productCode, { capitulo: null, confirmar: [] })
        .catch(() => null);
      lista = r?.items ?? [];
    }
    if (lista.length === 0) return null;
    try {
      const { url, minutos } = await rService.libroEnExcel({
        userId: licencia.user.id,
        productCode: licencia.productCode,
        hojas: verificacion.hojasDeTrazabilidad(lista),
        archivo: 'TRAZABILIDAD.xlsx',
      });
      return darEnlace({ texto: 'Haz clic aquí para descargar la trazabilidad de tus citas en Excel', url, minutos });
    } catch (error) {
      if (!(error instanceof MotorNoDisponible)) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo armar la trazabilidad en Excel');
      }
      return null;
    }
  };

  /**
   * En un conector de prueba, las herramientas que trabajan también gastan cupo.
   *
   * A un comprador solo le descuenta `redactar`: lo demás es su proyecto y ya lo
   * pagó. Un invitado no pagó nada, y «Consultas al día» en el enlace se lee
   * como lo que dice: cuántas veces puede usar el conector. Sin esto, un
   * invitado con tope de 5 hizo trece búsquedas en la literatura en una tarde.
   *
   * Siguen sin gastar lo que orienta —lista, estado, proyecto, ver— y lo que
   * guarda: su Claude guarda avances por su cuenta, y cobrarlos dejaría a
   * alguien sin cupo por conservar lo que ya se le dio.
   *
   * Devuelve `{ bloqueo }` con la respuesta si no le queda, o `{ reserva }`.
   */
  const esPrueba = Boolean(licencia.user?.trialLink);
  async function cupoDePrueba(tool, prompt) {
    if (!esPrueba) return {};
    const cupo = await licenseService.reserveLimits(licencia);
    if (cupo.permitido) return { reserva: cupo.reserva };
    await licenseService.recordUsage({
      licenseId: licencia.id,
      tool,
      prompt,
      ok: false,
      kind: 'BLOCKED_LIMIT',
    });
    return { bloqueo: texto(cupo.motivo) };
  }

  // ── Catálogo ─────────────────────────────────────────────────────────────
  server.registerTool(
    'listar_capitulos',
    {
      title: 'Capítulos disponibles',
      description:
        'El catálogo de ESTA licencia: los capítulos que trabaja el método y las herramientas ' +
        'de apoyo que trae, con lo que hace cada uno y lo que necesita. ÚSALA cuando haga falta ' +
        'saber qué tiene disponible el tesista, o qué hace algo en concreto. No en cada ' +
        'conversación: por dónde va su proyecto lo dice "mi_proyecto" — aquí están las ' +
        'capacidades, allí el estado.',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      // Solo los capítulos del grupo que esta licencia compró. Sin el filtro,
      // quien pagara el humanizador vería también el método de tesis.
      const skills = await skillService.listCatalog(licencia.productCode);
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'listar_capitulos' });

      if (skills.length === 0) {
        return texto('Todavía no hay capítulos publicados. Escribe a Acosta | IA & Research.');
      }

      // Una licencia de entrega no necesita que la skill esté subida a la
      // Skills API: el método sale del bundle que ya está en este servidor.
      // Sin esto, el catálogo diría «pendiente de publicar» mientras `redactar`
      // funciona, que es la peor combinación posible.
      const entregaDirecta = licencia.delivery === 'INSTRUCTIONS';
      const disponible = (s) => entregaDirecta || Boolean(s.anthropicSkillId);
      const publicados = skills.filter(disponible);

      const lineas = skills.map((s) => {
        // El motivo tiene que ser inequívoco: sin él, el asistente se inventa
        // una explicación —«será que no has definido el tema»— y el tesista se
        // queda pensando que el fallo es suyo.
        const pendiente = disponible(s)
          ? ''
          : env.skillsSimuladas
            ? '  [MODO DE PRUEBA]'
            : '  [pendiente de publicar por Acosta]';
        return `${s.displayName}${pendiente}\n    clave: ${s.code}\n    ${s.summary}`;
      });

      // En modo de prueba se avisa por delante: el asistente tiene que decirlo,
      // porque el texto que va a recibir el usuario NO sirve para su tesis y no
      // debe confundirse con el producto.
      const aviso = env.skillsSimuladas && !entregaDirecta
        ? '\n\nESTE SERVIDOR ESTÁ EN MODO DE PRUEBA. Los capítulos responden, pero con ' +
          'texto de ejemplo, no con el método real. Adviértelo antes de trabajar nada.'
        : publicados.length === 0
          ? '\n\nNINGÚN capítulo está publicado todavía. No es nada que haya hecho ' +
            'el usuario ni le falte configurar: es que Acosta | IA & Research aún no los ' +
            'ha activado en el servidor. No sugieras soluciones al usuario ni le pidas datos.'
          : '';

      // El perfil de artículo lo comparten el empírico y la revisión: sin esto la
      // lista de un artículo se titulaba «Método de tesis» (7-nov-2026).
      const nombreDeLaRuta =
        perfil.ruta ??
        (perfil.tipo === 'informe'
          ? 'Ruta del informe'
          : perfil.tipo === 'articulo'
            ? esRevision(licencia.productCode)
              ? 'Ruta del Artículo de Revisión'
              : 'Ruta del Artículo Empírico'
            : 'Método de tesis');
      return texto(
        `${nombreDeLaRuta} — Acosta | IA & Research\n\n${lineas.join('\n\n')}${aviso}\n\n` +
          'Para trabajar un capítulo usa la herramienta "redactar" con la clave correspondiente.',
      );
    },
  );

  // ── Estado de la licencia ────────────────────────────────────────────────
  server.registerTool(
    'estado_licencia',
    {
      title: 'Estado de la licencia',
      description: 'Muestra a nombre de quién está esta licencia y cuánto se ha usado.',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'estado_licencia' });

      const uso = await licenseService.usageSummary(licencia);
      const caduca = licencia.expiresAt
        ? `Caduca el ${licencia.expiresAt.toISOString().slice(0, 10)}.`
        : 'Sin fecha de caducidad.';

      // El cupo solo se menciona si existe: decirle «0 de 0» a quien no tiene
      // tope no informa de nada y preocupa. La redacción vive en
      // `license.limits` porque es donde está el porqué, y porque así se puede
      // probar sin levantar medio servidor.
      const cupo = licenseService.describirCupo(uso);

      // El titular de un conector de prueba es de relleno: su correo no existe
      // y enseñarlo solo haría pensar que alguien se equivocó de cuenta.
      const titular = licencia.user.trialLink
        ? `Conector de prueba de «${licencia.user.trialLink.name}».`
        : `Licencia activa a nombre de ${licencia.user.firstName} (${licencia.user.email}).`;

      return texto(
        `${titular}\n` +
          `Producto: ${licencia.productCode}\n` +
          // En una prueba ese total mezcla lo que no gasta cupo, y al lado de
          // «5 consultas cada día» se lee como que ya se pasó. El cupo lo dice.
          (esPrueba ? '' : `Consultas realizadas en total: ${licencia.callsTotal}\n`) +
          (cupo.length > 0 ? `${cupo.join('\n')}\n` : '') +
          `${caduca}\n\n` +
          'Esta licencia es individual. Compartir la URL del conector puede provocar su revocación.',
      );
    },
  );

  // ── La memoria del proyecto ──────────────────────────────────────────────
  //
  // Estas dos son la diferencia entre un conector que contesta y uno que
  // acompaña una tesis. Van fuera de cualquier condición: no dependen de que
  // haya corpus, ni de cómo se entregue el método.

  server.registerTool(
    'mi_proyecto',
    {
      // El autor de un libro veía «su tesis» en cada llamada (prueba del 23-nov).
      title: perfil.modalidad === 'libro' ? 'Por dónde va su libro' : 'Por dónde va su tesis',
      description:
        'El panorama del proyecto del tesista: su tema, su universidad, en qué punto está ' +
        'cada capítulo y cuál le toca. LLÁMALA AL EMPEZAR CUALQUIER CONVERSACIÓN NUEVA, ' +
        'antes de preguntarle nada. Si ya lo sabemos, preguntárselo otra vez es hacerle ' +
        'repetir lo que ya contó. Lo ACORDADO en un capítulo no viene aquí: eso se pide ' +
        'con "ver_capitulo".',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'mi_proyecto' });

      const panorama = await projectService.resumen(licencia.user.id, licencia.productCode);
      // Un documento subido para citar no es avance de capítulos: se dice aparte,
      // y también a quien no tiene nada más guardado.
      const subido = await documentoService
        .aviso(licencia.user.id, licencia.productCode)
        .catch(() => null);

      // Con varias tesis, cuál es la activa va delante de todo: lo de debajo es
      // solo de ella, y también cuando la activa está en blanco.
      const varias = await bloqueDeVarias().catch((error) => {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar la lista de tesis');
        return null;
      });
      const conVarias = (cuerpo) => texto(varias ? `${varias}\n\n───────────\n\n${cuerpo}` : cuerpo);

      if (!panorama && subido) return conVarias(subido);

      if (!panorama) {
        return conVarias(
          'Todavía no hay nada guardado de este proyecto.\n\n' +
            'Según vayáis fijando cosas —el tema, los objetivos, la metodología— guárdalas ' +
            'con "guardar_avance". No lo dejes para el final de la conversación: si se corta, ' +
            'se pierde, y el tesista tendrá que contarlo todo otra vez.',
        );
      }

      // Debajo del panorama, nunca delante: primero dónde está, luego qué más
      // puede hacer en la web. Si falla, el panorama sale igual.
      const consejo = await consejos
        .consejoPara({ userId: licencia.user.id, productCode: licencia.productCode })
        .catch((error) => {
          logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar el consejo');
          return null;
        });

      const conDocumento = subido ? `${panorama}\n\n${subido}` : panorama;
      return conVarias(consejo ? `${conDocumento}\n\n───────────\n\n${consejo}` : conDocumento);
    },
  );

  /**
   * Varias tesis (o artículos) del mismo método: cuál se usa, desde la conversación.
   *
   * La activa solo se cambiaba en el panel, y el conector trabaja siempre sobre
   * ella: quien llevaba dos tesis y abría Claude sin pasar antes por la web
   * escribía en la que no era. Ahora Claude pregunta y la cambia aquí.
   *
   * Solo con el permiso de «varias tesis» en la licencia: sin él no hay nada que
   * elegir, y la herramienta sobraría en el conector de todos los demás.
   */
  const CON_VARIAS = Boolean(licencia.variasTesis);
  const OTRA_OBRA = /^HUMANIZ/i.test(licencia.productCode ?? '')
    ? 'otro documento'
    : { articulo: 'otro artículo', informe: 'otro informe', docente: 'otro curso' }[perfil.tipo] ?? 'otra tesis';

  const lineaDeTesis = (t, i) =>
    `${i + 1}. «${t.nombre ?? 'Principal'}» — ${t.tema ?? 'sin tema todavía'}` +
    (t.palabras > 0 ? ` · ${t.palabras} palabras` : '') +
    (t.activa ? ' ← ACTIVA' : '');

  /** Lo que se pone delante del panorama y del primer tramo. Null si no hay nada que elegir. */
  async function bloqueDeVarias() {
    if (!CON_VARIAS) return null;
    const lista = await projectService.tesisDelMetodo(licencia.user.id, licencia.productCode);
    if (lista.length < 2) return null;

    return (
      `TIENE ${lista.length} TRABAJOS EN ESTE MÉTODO (cada uno es ${OTRA_OBRA}). Todo lo que leas y ` +
      `guardes es del ACTIVO:${N}${lista.map(lineaDeTesis).join(N)}${N}${N}` +
      'ANTES DE TRABAJAR, si en esta conversación todavía no se lo preguntaste, PREGÚNTALE con cuál ' +
      'quiere trabajar hoy, nombrándoselos. Si elige uno que no es el activo, cámbialo con ' +
      '"elegir_proyecto" (su número) y vuelve a llamar a "mi_proyecto". NO lo mandes a su perfil de ' +
      'acostaresearch.com a cambiarlo.'
    );
  }

  /**
   * Una licencia, un tema (22-nov-2026). Ver `licensing/license.tema`.
   *
   * Devuelven el texto para Claude cuando NO se entrega, o null. Si la
   * comprobación falla, se entrega: un fallo nuestro no puede dejar sin método
   * a quien pagó.
   */
  const CON_TEMA_ATADO = temaAtado.aplica(licencia);

  /** La fase del tema de este producto (la primera fase del catálogo). */
  async function claveDeLaFaseDelTema() {
    const catalogo = await skillService.listCatalog(licencia.productCode);
    return catalogo.find((s) => !projectService.esApoyo(s.displayName))?.code ?? null;
  }

  async function frenoDeTema(skill, tema) {
    if (!CON_TEMA_ATADO) return null;
    // 6-dic-2026: humanizar (y bajar la similitud) sirve para CUALQUIER
    // documento, también uno que no es de su investigación. Lo atado al tema
    // son las fases del método.
    if (temaAtado.esDeCualquierDocumento(skill)) return null;
    try {
      if (skill.code === (await claveDeLaFaseDelTema())) return null;
      const proyecto = await projectRepository.buscar(licencia.user.id, licencia.productCode);
      const freno = await temaAtado.revisarEntrega({ licencia, proyecto, tema, obra: SU_OBRA });
      return freno?.texto ?? null;
    } catch (error) {
      logger.error({ err: error, licenseId: licencia.id }, 'No se pudo comprobar el tema');
      return null;
    }
  }

  /**
   * ¿El Word subido es de otro tema? Solo se mira si hay tema guardado.
   *
   * Desde el 6-dic-2026 NO frena: se puede humanizar o bajar la similitud de
   * cualquier documento. Devuelve el aviso que va delante de su texto, para que
   * Claude no lo use en las fases ni cambie el tema por él, o ''.
   */
  async function avisoDeDocumentoDeOtroTema() {
    if (!CON_TEMA_ATADO) return '';
    try {
      const proyecto = await projectRepository.buscar(licencia.user.id, licencia.productCode);
      if (!proyecto?.tema) return '';
      const doc = await documentoService.textoParaElTema(licencia.user.id, licencia.productCode);
      if (!doc) return '';
      const aviso = temaAtado.avisoDeDocumentoAparte({ proyecto, textoDocumento: doc.texto, nombre: doc.nombre, obra: SU_OBRA });
      return aviso ? `${aviso}${N}${N}` : '';
    } catch (error) {
      logger.error({ err: error, licenseId: licencia.id }, 'No se pudo comprobar el tema del documento');
      return '';
    }
  }

  /** Lo que se antepone al leer su Word cuando aún no hay tema guardado. */
  async function avisoDeTemaPorGuardar() {
    if (!CON_TEMA_ATADO) return '';
    const proyecto = await projectRepository.buscar(licencia.user.id, licencia.productCode).catch(() => null);
    if (proyecto?.tema) return '';
    return (
      `${SU_OBRA[0].toUpperCase()}${SU_OBRA.slice(1)} TODAVÍA NO TIENE TEMA GUARDADO, y sin él no se le ` +
      'entregan las fases del método. Si este documento es de SU investigación, toma el título de aquí y ' +
      'guárdalo con "guardar_avance" ("tema"); si no lo trae, pregúntaselo una sola vez. Si solo quiere ' +
      'humanizarlo o bajarle la similitud y no es su investigación, NO guardes su título como tema: ' +
      `humanizar sirve para cualquier documento.${N}${N}`
    );
  }

  if (CON_VARIAS) {
    server.registerTool(
      'elegir_proyecto',
      {
        title: 'Con cuál de sus trabajos se trabaja',
        description:
          'Este tesista lleva VARIOS trabajos en el mismo método (cada uno es ' +
          `${OTRA_OBRA}), y todas las demás herramientas leen y guardan SOLO en el activo. Sin ` +
          '"numero", dice cuáles hay y cuál es el activo. Con "numero", deja ese como activo. ' +
          'ÚSALA cuando "mi_proyecto" avise de que tiene varios y elija uno que no es el activo, o ' +
          'cuando diga «trabajemos en mi otra tesis», «cambia al otro artículo». PREGÚNTALE antes de ' +
          'cambiar: nunca cambies por tu cuenta. Después de cambiar, llama a "mi_proyecto".',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            numero: {
              type: 'integer',
              minimum: 1,
              description: 'El número del trabajo en la lista, tal como sale aquí o en "mi_proyecto".',
            },
          },
          additionalProperties: false,
        }),
      },
      async ({ numero }) => {
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'elegir_proyecto' });
        const userId = licencia.user.id;
        const { productCode } = licencia;

        const lista = await projectService.tesisDelMetodo(userId, productCode);
        const listado = lista.map(lineaDeTesis).join(N);
        if (lista.length === 0) return texto('Todavía no hay nada guardado de este proyecto.');
        if (!numero) return texto(`Sus trabajos en este método:${N}${listado}`);

        const elegida = lista[numero - 1];
        if (!elegida) {
          return texto(`No hay ningún trabajo con el número ${numero}. Los que hay:${N}${listado}`);
        }
        if (elegida.activa) {
          return texto(`«${elegida.nombre ?? 'Principal'}» ya era el activo. No se cambió nada.`);
        }

        const cambiada = await projectService.activarTesis({ userId, productCode, id: elegida.id });
        if (!cambiada) {
          return texto('No se pudo cambiar: ese trabajo ya no existe. Vuelve a llamar sin "numero".');
        }
        return texto(
          `Ahora el activo es «${elegida.nombre ?? 'Principal'}». Todo lo que leas y guardes desde ` +
            'ahora es de ese trabajo, también en su panel de la web. Llama a "mi_proyecto" para ver ' +
            'por dónde va, y díselo al tesista en una frase.',
        );
      },
    );
  }

  server.registerTool(
    'ver_capitulo',
    {
      title: 'Lo acordado en un capítulo',
      description:
        'Lo que quedó decidido en UN capítulo: los campos ya fijados, los que faltan y lo ' +
        'que necesita de capítulos anteriores. ÚSALA ANTES DE PREGUNTARLE NADA sobre un ' +
        'capítulo: "mi_proyecto" da el panorama y esta da el detalle. ' +
        'Con "texto": true devuelve en cambio el TEXTO GUARDADO del capítulo, por partes: ' +
        'LÉELO cuando un capítulo se escribe sobre otro —la Discusión sobre los Resultados, las ' +
        'Conclusiones sobre todo lo anterior— en vez de pedirle al tesista que lo pegue, y ' +
        'TAMBIÉN PARA HUMANIZAR O CORREGIR lo ya escrito con vosotros: se reescribe, se vuelve a ' +
        'guardar con "guardar_capitulo" y se le da el Word con "enlace_del_word", sin que tenga ' +
        'que descargar ni subir nada.',
      inputSchema: perfil.tipo === 'docente' ? ESQUEMA_VER_CAPITULO_DOCENTE : ESQUEMA_VER_CAPITULO,
    },
    async ({ capitulo, texto: conTexto, parte, numerado, desde, seccion }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'ver_capitulo' });

      // Mismo filtro que en guardar_capitulo: leer el acuerdo de un capítulo
      // que no es de esta licencia es leer el proyecto de otro método.
      // Las secciones aparte del informe (resumen, introducción) no están en el
      // catálogo, pero se leen como un capítulo. En tesis y artículo no hay.
      const aparte = await projectService.seccionDelDocumento(licencia.user.id, licencia.productCode, capitulo);
      const skill = aparte ?? (await skillService.findByCode(capitulo));
      if (!skill || (!aparte && !skillService.perteneceAlGrupo(skill, licencia.productCode))) {
        return texto(
          `No existe ningún capítulo con la clave "${capitulo}". ` +
            'Usa mi_proyecto para ver las claves válidas.',
        );
      }

      // El texto guardado, cuando se pide. Es lo que Claude necesita para
      // escribir un capítulo sobre otro sin que el tesista tenga que pegarlo.
      // Numerado también en los capítulos propios de su facultad y en las
      // secciones aparte: hasta el 7-nov se les ignoraba "numerado" y salían
      // sin ningún ¶ (caso de un TFM de 6.715 palabras).
      if (conTexto && numerado) {
        const numerados = await redaccion.capituloNumerado(licencia.user.id, licencia.productCode, capitulo, { desde });
        if (!numerados) {
          return texto(`«${skill.displayName}» todavía no tiene texto guardado.`);
        }
        return texto(
          `Texto guardado de «${skill.displayName}», por párrafos · ${numerados.total} bloques · ` +
            `${numerados.palabras} palabras.${N}${N}${numerados.lineas.join(N + N)}${N}${N}` +
            (numerados.siguiente
              ? `SIGUE: pide "desde": ${numerados.siguiente} para el resto.`
              : 'Es el final del capítulo.') +
            `${N}${N}Lo que va entre corchetes al principio NO es del texto: [titulo], [tabla], [figura], ` +
            '[lista] y [rotulo] no se reescriben. Para cambiar párrafos sueltos usa "reescribir_parrafos" ' +
            'con su número; NO vuelvas a guardar el capítulo entero para eso.',
        );
      }

      // Una sola sesión, instrumento o material (solo el perfil docente tiene «seccion»).
      if (conTexto && seccion && !aparte) {
        const leido = await projectService.textoDeCapitulo(licencia.user.id, licencia.productCode, capitulo, {
          seccion,
        });
        if (!leido) {
          return texto(
            `Ya no se puede consultar «${skill.displayName}» con esta licencia. ` +
              'Usa mi_proyecto para ver los capítulos disponibles.',
          );
        }
        if (leido.vacio) return texto(`«${skill.displayName}» todavía no tiene texto guardado.`);
        const hay = leido.titulos.length > 0 ? leido.titulos.map((t) => `«${t}»`).join(', ') : 'ninguna';
        return texto(
          leido.seccion
            ? `«${seccion}» en «${skill.displayName}»:${N}${N}${leido.seccion}${N}${N}` +
                `Secciones guardadas: ${hay}. Para corregirla, "guardar_capitulo" con "seccion": ` +
                `"${seccion}" y el texto entero de esa sección; las demás no se tocan.`
            : `No hay ninguna sección «${seccion}» en «${skill.displayName}». Las guardadas son: ${hay}.`,
        );
      }

      if (conTexto) {
        const leido = await projectService.textoDeCapitulo(
          licencia.user.id,
          licencia.productCode,
          capitulo,
          { parte },
        );
        if (!leido) {
          return texto(
            `Ya no se puede consultar «${skill.displayName}» con esta licencia. ` +
              'Usa mi_proyecto para ver los capítulos disponibles.',
          );
        }
        if (leido.vacio) {
          return texto(
            `«${skill.displayName}» todavía no tiene texto guardado. Si el tesista lo escribió ` +
              'fuera de la plataforma, pídele que lo pegue; si se redactó en otra conversación y ' +
              'no se guardó, guárdalo antes con "guardar_capitulo".',
          );
        }

        const sigue =
          leido.parte < leido.partes
            ? `SIGUE: pide "parte": ${leido.parte + 1} para leer el resto.`
            : 'Es el final del capítulo.';
        return texto(
          `Texto guardado de «${skill.displayName}» · parte ${leido.parte} de ${leido.partes} · ` +
            `${leido.palabras} palabras en total.${N}${N}${leido.texto}${N}${N}${sigue}${N}${N}` +
            'Está tal como se guardó: las citas van con su clave [AR…] y las tablas en su bloque. ' +
            'Úsalo para leer lo ya escrito. NO lo vuelvas a guardar con cambios que el tesista ' +
            'no haya pedido.',
        );
      }

      if (aparte) {
        return texto(
          `«${skill.displayName}» es una sección aparte: no tiene campos que fijar. ` +
            'Pide "texto": true para leer lo que tiene guardado.',
        );
      }

      const detalle = await projectService.detalleDeCapitulo(
        licencia.user.id,
        licencia.productCode,
        capitulo,
      );

      // Solo se llega aquí si el capítulo dejó de ser de esta licencia entre
      // la comprobación de arriba y la lectura. Un capítulo que existe pero
      // todavía no tiene nada guardado SÍ devuelve detalle: sus campos en
      // blanco son justo lo que hay que ir preguntándole al tesista.
      if (!detalle) {
        return texto(
          `Ya no se puede consultar «${skill.displayName}» con esta licencia. ` +
            'Usa mi_proyecto para ver los capítulos disponibles.',
        );
      }

      return texto(detalle);
    },
  );

  server.registerTool(
    'guardar_avance',
    {
      title: 'Recordar lo que quedó decidido',
      description:
        'Guarda en el servidor lo que se ha acordado, para que siga estando la próxima vez ' +
        'aunque sea en otra conversación. Úsala EN CUANTO se fije algo —el tema, los ' +
        'objetivos, la población, el diseño—, no al terminar. Guarda lo acordado en dos o ' +
        'tres frases, nunca el texto del capítulo.',
      inputSchema:
        perfil.tipo === 'informe'
          ? ESQUEMA_GUARDAR_AVANCE_INFORME
          : perfil.modalidad === 'tsp'
            ? ESQUEMA_GUARDAR_AVANCE_TSP
            : perfil.modalidad === 'libro'
              ? ESQUEMA_GUARDAR_AVANCE_LIBRO
              : perfil.tipo === 'docente'
                ? ESQUEMA_GUARDAR_AVANCE_DOCENTE
                : ESQUEMA_GUARDAR_AVANCE,
    },
    async (entrada) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'guardar_avance' });

      // Guardar el avance de un capítulo que no es suyo escribiría en la
      // memoria del proyecto una clave que después nadie sabe interpretar.
      if (entrada.capitulo) {
        const skill = await skillService.findByCode(entrada.capitulo);
        if (!skill || !skillService.perteneceAlGrupo(skill, licencia.productCode)) {
          return texto(
            `No existe ningún capítulo con la clave "${entrada.capitulo}". ` +
              'Usa listar_capitulos para ver las claves válidas. No se ha guardado nada.',
          );
        }
      }

      // Una licencia, un tema (22-nov-2026): con trabajo guardado, el tema no se
      // cambia por otro distinto desde aquí. Lo demás de la llamada sí se guarda.
      let temaRechazado = null;
      if (entrada.tema && CON_TEMA_ATADO) {
        try {
          const freno = await temaAtado.revisarCambioDeTema({
            licencia,
            proyecto: await projectRepository.buscar(licencia.user.id, licencia.productCode),
            temaNuevo: entrada.tema,
            faseDelTema: await claveDeLaFaseDelTema(),
            obra: SU_OBRA,
          });
          if (freno) {
            temaRechazado = freno.texto;
            entrada = { ...entrada, tema: undefined };
          }
        } catch (error) {
          logger.error({ err: error, licenseId: licencia.id }, 'No se pudo comprobar el cambio de tema');
        }
      }

      try {
        const { etapa, camposGuardados } = await projectService.guardarAvance({
          userId: licencia.user.id,
          productCode: licencia.productCode,
          ...entrada,
        });

        const guardado = [];
        if (entrada.tema) guardado.push('el tema');
        if (entrada.carrera) guardado.push('la carrera');
        if (entrada.universidad) guardado.push('la universidad');
        if (entrada.pais) guardado.push(`el país (${paises.nombreDe(entrada.pais)})`);
        if (entrada.informe) guardado.push('la ficha del informe');
        if (entrada.estiloCitas) {
          guardado.push(`la norma de citas (${normas.normaDe(entrada.estiloCitas).nombre})`);
        }
        if (entrada.idiomaCitas) {
          guardado.push(`el idioma de las citas (${normas.idiomaDe(entrada.idiomaCitas).nombre})`);
        }
        if (etapa) {
          guardado.push(
            `el capítulo ${etapa.skillCode}` +
              (etapa.estado === 'LISTO' ? ', que queda dado por bueno' : ''),
          );
        }
        // Se dice CUÁLES se guardaron, no cuántos. Si el asistente mandó un
        // campo con otro nombre, así lo ve en vez de dar por hecho que entró.
        if (camposGuardados?.length > 0) guardado.push(camposGuardados.join(', '));

        const respuesta =
          guardado.length > 0
            ? `Guardado: ${guardado.join(', ')}. Estará aquí la próxima vez que abra una conversación.`
            : temaRechazado
              ? ''
              : 'No mandaste nada que guardar.';
        return texto(temaRechazado ? `${temaRechazado}${respuesta ? `${N}${N}${respuesta}` : ''}` : respuesta);
      } catch (error) {
        // Un fallo al guardar no puede parecer un éxito: el asistente daría por
        // recordado algo que se perdió, y nadie lo sabría hasta semanas después.
        logger.error(
          { err: error, licenseId: licencia.id },
          'No se pudo guardar el avance del proyecto',
        );
        return texto(
          'No se pudo guardar eso: ' +
            (error?.issues?.[0]?.message ?? 'error del servidor') +
            '. Vuelve a intentarlo; si insiste, sigue trabajando y avísale de que este ' +
            'avance no ha quedado guardado.',
        );
      }
    },
  );

  server.registerTool(
    'guardar_capitulo',
    {
      title: 'Guardar el capítulo escrito',
      description:
        'Guarda el texto de un capítulo en el servidor, para que el tesista se lo pueda ' +
        `descargar en Word con todos los demás, en orden${esRevision(licencia.productCode) ? '' : ' y con su portada'}. ` +
        'GUÁRDALO CADA VEZ QUE LE ENSEÑES UN APARTADO NUEVO O CORREGIDO, antes de pasar al ' +
        'siguiente, sin esperar a que dé por bueno el capítulo entero y sin que te lo pida: no ' +
        'sabe que esto existe, y lo que no se guarde aquí se pierde si la conversación se llena. ' +
        'Un apartado nuevo va con "anadir" (o con "despuesDe" si va en medio); uno corregido, solo ' +
        'él con "seccion": así no hace falta reenviar el capítulo ni se borra lo demás. Si el ' +
        'tesista dice que va a abrir otro chat o que la conversación se llenó, guarda antes todo ' +
        'lo que falte. ' +
        'Manda el texto limpio, sin comentarios tuyos.',
      inputSchema:
        perfil.tipo === 'informe'
          ? ESQUEMA_GUARDAR_CAPITULO_INFORME
          : perfil.tipo === 'docente'
            ? ESQUEMA_GUARDAR_CAPITULO_DOCENTE
            : ESQUEMA_GUARDAR_CAPITULO,
    },
    async (entrada) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'guardar_capitulo' });

      const aparte = await projectService.seccionDelDocumento(
        licencia.user.id,
        licencia.productCode,
        entrada.capitulo,
      );
      const skill = aparte ?? (await skillService.findByCode(entrada.capitulo));
      if (!skill || (!aparte && !skillService.perteneceAlGrupo(skill, licencia.productCode))) {
        return texto(
          `No existe ningún capítulo con la clave "${entrada.capitulo}". ` +
            'Usa listar_capitulos para ver las claves del método, y mi_proyecto para las de los ' +
            'capítulos propios de su facultad. No se ha guardado nada.',
        );
      }

      try {
        const { palabras } = await projectService.guardarCapitulo({
          userId: licencia.user.id,
          productCode: licencia.productCode,
          ...entrada,
        });

        // La revisión de redacción que antes imprimía cada skill en el chat. Si
        // falla, el capítulo ya está guardado y eso es lo que importa. No en las
        // sesiones: es de prosa académica, y una sesión es casi toda tabla con
        // la misma estructura repetida, que saldría entera como «muletilla».
        const avisos = aparte || perfil.tipo === 'docente'
          ? []
          : await redaccion
              .avisosDeRedaccion(licencia.user.id, licencia.productCode, entrada.capitulo)
              .catch((error) => {
                logger.error({ err: error, licenseId: licencia.id }, 'No se pudo revisar la redacción');
                return [];
              });
        const revision =
          avisos.length > 0
            ? `AVISOS DE REDACCIÓN (el servidor ya revisó el capítulo; no hagas otra auditoría en el chat):${N}` +
              `${avisos.map((a) => `- ${a}`).join(N)}${N}` +
              'Léelo con "ver_capitulo" ("texto": true, "numerado": true), corrige esos párrafos con ' +
              `"reescribir_parrafos" y después dale el Word.${N}${N}`
            : '';

        // La propuesta de tema (y las fichas de trabajo) no van al Word: mandar a
        // pedir el enlace aquí contradecía a la propia skill.
        // La Ficha del artículo sí se entrega en Word, pero aparte y armada aquí:
        // con el script de la skill, en claude.ai, tardaba siete minutos.
        if (/^(articulo|revision)-fase0-/.test(entrada.capitulo)) {
          const titulo = entrada.capitulo.startsWith('revision') ? 'Ficha de la revisión' : 'Ficha del artículo';
          let enlaceFicha;
          try {
            const { url, minutos } = await rService.fichaEnWord({
              userId: licencia.user.id,
              productCode: licencia.productCode,
              titulo,
              texto: entrada.texto,
              archivo: 'FICHA.docx',
            });
            enlaceFicha =
              `LA FICHA EN WORD YA ESTÁ ARMADA (no la armes tú ni copies ningún script): dale este enlace:${N}` +
              (await darEnlace({ texto: 'Haz clic aquí para descargar tu Ficha en Word', url, minutos })) +
              `${N}${N}`;
          } catch (error) {
            if (!(error instanceof MotorNoDisponible)) {
              logger.error({ err: error, licenseId: licencia.id }, 'No se pudo armar la Ficha en Word');
            }
            enlaceFicha =
              'La Ficha en Word no se pudo armar ahora en el servidor: dásela en el chat como Markdown ' +
              `y dile que la pida otra vez más tarde. No copies el script de la skill.${N}${N}`;
          }
          return texto(
            `Guardado. «${skill.displayName}» lleva ${palabras} palabras.${N}${N}` +
              revision +
              enlaceFicha +
              'Esta Ficha NO va en el Word del artículo: es el documento de trabajo que leen las fases ' +
              'siguientes. No llames a "enlace_del_word" por ella.',
          );
        }

        if (/^articulo-fase1-/.test(entrada.capitulo)) {
          // Con todo lo guardado, no solo esta llamada: puede venir por partes.
          const matriz = await enlaceDeLaMatriz();
          return texto(
            `Guardado. «${skill.displayName}» lleva ${palabras} palabras.${N}${N}` +
              revision +
              (matriz
                ? `LA MATRIZ EN EXCEL YA ESTÁ ARMADA (no la armes tú ni escribas ningún script): dale ` +
                  `este enlace:${N}${matriz}${N}${N}` +
                  'Sale una hoja por cada título «##» con su tabla. Si falta una hoja o una columna, ' +
                  `corrige el texto y guárdalo otra vez: el Excel se rehace.${N}${N}`
                : 'La Matriz en Excel no se pudo armar ahora en el servidor: dásela en el chat como ' +
                  `tablas y dile que la pida otra vez más tarde con "enlace_del_word".${N}${N}`) +
              'La Matriz NO va en el Word del artículo: es el documento de trabajo que leen las fases ' +
              'siguientes. Si la vuelve a pedir, "enlace_del_word" la da junto con la Ficha.',
          );
        }

        if (NUNCA_EN_EL_DOCUMENTO.has(entrada.capitulo)) {
          return texto(
            `Guardado. «${skill.displayName}» lleva ${palabras} palabras.\n\n` +
              revision +
              'Esto NO va en el Word de la tesis: es la ficha de trabajo que el tesista lleva a su ' +
              'asesor y que leen las fases siguientes. No llames a "enlace_del_word" por esto; ' +
              'la ficha está en el chat, de donde la puede copiar.',
          );
        }

        // Cero citas inventadas y cifras de datos reales, en el momento de guardar.
        const control = await projectService
          .controlAlGuardar(licencia.user.id, licencia.productCode, entrada.capitulo)
          .catch((error) => {
            logger.error({ err: error, licenseId: licencia.id }, 'No se pudo revisar citas y cifras');
            return [];
          });
        const controlTexto =
          control.length > 0
            ? 'CITAS Y DATOS (arréglalo antes de seguir: ninguna cita inventada, ninguna cifra que no ' +
              `salga de sus datos):${N}${control.map((a) => `- ${a}`).join(N)}${N}${N}`
            : '';

        return texto(
          `Guardado. «${skill.displayName}» lleva ${palabras} palabras.\n\n` +
            revision +
            controlTexto +
            'DALE AQUÍ MISMO EL WORD con "enlace_del_word": sale con todos los capítulos que ' +
            (perfil.tipo === 'articulo'
              ? 'llevéis, en orden, como manuscrito de revista (el título arriba, sin portada, sin ' +
                'índice y sin nombres de autor: la autoría entra en la Fase 8; no le preguntes a ' +
                'nombre de quién va) y con las referencias en la norma del proyecto. '
              : 'llevéis, en orden, con su portada y con las referencias en la norma del proyecto. ') +
            `En su perfil de la web NO hay ninguna descarga de ${SU_OBRA}: no lo mandes allí a ` +
            'buscarla.',
        );
      } catch (error) {
        // Un texto que no cumple el formato (sin «##», una sección que no existe)
        // es un rechazo con su corrección, no un fallo del servidor: la IA lo
        // reenvía bien en segundos, y como error llegaba al móvil cada vez.
        if (error?.issues) {
          logger.warn({ licenseId: licencia.id, motivo: error.issues[0]?.message }, 'Capítulo rechazado por el formato del texto');
        } else {
          logger.error({ err: error, licenseId: licencia.id }, 'No se pudo guardar el texto del capítulo');
        }
        // Decirle «guardado» cuando no se guardó sería lo peor que puede pasar
        // aquí: el tesista cerraría la conversación creyendo que su capítulo
        // está a salvo.
        return texto(
          'NO se pudo guardar: ' +
            (error?.issues?.[0]?.message ?? 'error del servidor') +
            '. AVÍSALE de que este capítulo no ha quedado guardado en el servidor y que ' +
            'no cierre la conversación sin copiarlo.',
        );
      }
    },
  );

  // ── Cambiar párrafos sueltos de un capítulo guardado ─────────────────────
  //
  // Humanizar o bajar la similitud de tres párrafos obligaba a reenviar el
  // capítulo entero con guardar_capitulo: miles de palabras de salida por un
  // cambio pequeño. Aquí van solo los párrafos, y el servidor los pone en su
  // sitio con las mismas comprobaciones que el Word subido.
  server.registerTool(
    'reescribir_parrafos',
    {
      title: 'Cambiar párrafos de un capítulo guardado',
      description:
        'Reemplaza párrafos sueltos de un capítulo ya guardado en el proyecto, por su número (¶7), sin ' +
        'reenviar el capítulo entero. Los números salen de "ver_capitulo" con "texto": true y "numerado": ' +
        'true, o de "ver_lo_marcado". ÚSALA para humanizar, bajar la similitud o corregir los AVISOS DE ' +
        'REDACCIÓN de "guardar_capitulo". Al humanizar, trabaja en bloques de hasta 10 párrafos según el ' +
        'modo elegido: revisar cada bloque con antes y ahora, solo el primero o guardar seguido y revisar ' +
        'al final. Manda el texto NUEVO completo de cada párrafo. El servidor ' +
        'rechaza el párrafo si cambian las cifras o los años, si lo que va entre comillas no se copió tal ' +
        'cual, si desaparece un apellido citado o si las claves [AR…] y [FALTA FUENTE] no son las mismas. ' +
        'Títulos, tablas, figuras, listas y rótulos no se aceptan. Un párrafo sale como un párrafo. Hasta 40 ' +
        'por llamada. Para CORREGIR UN DATO que el autor pidió (añadir el número de remuestreos, cambiar una ' +
        'cifra mal copiada del análisis) pasa "corregirDatos": true: entonces las cifras sí pueden cambiar, ' +
        'y lo demás se sigue comprobando. NUNCA lo uses al humanizar.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          capitulo: { type: 'string', description: 'Clave del capítulo, como en mi_proyecto: "marco-teorico".' },
          corregirDatos: {
            type: 'boolean',
            description:
              'true solo para corregir un dato a pedido del autor: deja cambiar las cifras del párrafo. ' +
              'Nunca al humanizar.',
          },
          parrafos: {
            type: 'array',
            minItems: 1,
            maxItems: 40,
            items: {
              type: 'object',
              properties: {
                p: { type: 'integer', minimum: 1, description: 'El número del párrafo: 7 para ¶7.' },
                texto: { type: 'string', minLength: 1, maxLength: 16000, description: 'El párrafo nuevo entero.' },
                intocables: CAMPO_INTOCABLES,
              },
              required: ['p', 'texto'],
              additionalProperties: false,
            },
          },
        },
        required: ['capitulo', 'parrafos'],
        additionalProperties: false,
      }),
    },
    async ({ capitulo, parrafos, corregirDatos = false }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'reescribir_parrafos' });
      // Como en ver_capitulo y guardar_capitulo: también los capítulos propios
      // de su facultad y las secciones aparte, que no están en el catálogo.
      const aparte = await projectService.seccionDelDocumento(licencia.user.id, licencia.productCode, capitulo);
      const skill = aparte ?? (await skillService.findByCode(capitulo));
      if (!skill || (!aparte && !skillService.perteneceAlGrupo(skill, licencia.productCode))) {
        return texto(`No existe ningún capítulo con la clave "${capitulo}". Usa mi_proyecto para ver las claves.`);
      }
      try {
        const r = await redaccion.reescribirParrafos({
          userId: licencia.user.id,
          productCode: licencia.productCode,
          capitulo,
          parrafos,
          corregirDatos,
        });
        if (!r) return texto(`«${skill.displayName}» no tiene texto guardado: no hay párrafos que cambiar.`);
        // Con cifras cambiadas, el mismo control que al guardar el capítulo entero.
        if (corregirDatos && r.guardados > 0) {
          const control = await projectService
            .controlAlGuardar(licencia.user.id, licencia.productCode, capitulo)
            .catch(() => []);
          r.avisos.push(...control);
        }
        const rechazos =
          r.rechazados.length > 0
            ? `${N}${N}RECHAZADOS (${r.rechazados.length}), NO se guardaron:${N}` +
              r.rechazados.map((x) => `¶${x.p}: ${x.motivo}`).join(N)
            : '';
        const avisos =
          r.avisos.length > 0 ? `${N}${N}AVISOS (ya guardados; rehazlos si hace falta):${N}${r.avisos.join(N)}` : '';
        return texto(
          `Guardados ${r.guardados} párrafos en «${skill.displayName}», que lleva ${r.palabras} palabras.` +
            `${rechazos}${avisos}${N}${N}Cuando termines, dale su Word con "enlace_del_word".`,
        );
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudieron reescribir los párrafos');
        return texto('NO se pudieron guardar los párrafos: error del servidor. Vuelve a intentarlo.');
      }
    },
  );

  // ── Lo que marcó Turnitin ────────────────────────────────────────────────
  //
  // Una sola entrada para los dos reportes (IA y similitud) y los dos sitios
  // donde puede estar la tesis (su Word subido o los capítulos del proyecto).
  server.registerTool(
    'ver_lo_marcado',
    {
      title: 'Lo que marcó el reporte',
      description:
        'PARA BAJAR LA SIMILITUD ("reporte": "similitud"): devuelve SOLO los párrafos que marcó el reporte de ' +
        'similitud de Turnitin que el tesista subió por el enlace de "subir_mi_documento". Los cruza con su Word subido o, si no subió ninguno, con los ' +
        'capítulos guardados en el proyecto. Trae las reglas para reescribirlos y la voz del tesista: no ' +
        'hace falta cargar la skill entera ni leer la tesis completa. Lo ya reescrito no vuelve a salir; la ' +
        'tanda siguiente se pide volviendo a llamar. Si quiere trabajar con su reporte y no está subido, dile ' +
        'que lo suba por ese enlace. ' +
        'PARA HUMANIZAR CON SU REPORTE DE IA ("reporte": "ia"): si subió el reporte de IA de Turnitin o el de ' +
        'Huella IA (PDF), devuelve solo los párrafos que marcó, también los ya humanizados que sigue marcando, ' +
        'con las reglas para hacerlo DE UNA VEZ, salvo la prueba previa cuando siguen marcados 20 o más ya ' +
        'humanizados: primero hasta 10 consecutivos y un reporte nuevo. Subirlo es opcional: sin reporte, "ia" trabaja lo rojo o, si ' +
        'no hay rojo, toda la prosa. ' +
        'PARA HUMANIZAR, CON SU PROPIO RESALTADO: si el tesista dice que marcó en rojo en su Word lo que hay ' +
        'que humanizar (con el resaltador o con la letra en rojo), usa "reporte": "rojo": devuelve solo lo rojo ' +
        'del Word subido, y de los párrafos con solo una parte en rojo, qué parte es. ' +
        'SIN ROJO, usa "reporte": "todo": toda la prosa que aún no se humanizó. Con Word subido es ese Word; si no, o si pasas "capitulo", los capítulos ' +
        'guardados (uno o todos). ES LA ENTRADA POR DEFECTO para «humaniza mi tesis / mi capítulo / mi ' +
        'documento»: no hace falta leer antes con "ver_mi_documento" ni con "ver_capitulo".',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          reporte: {
            type: 'string',
            enum: ['ia', 'similitud', 'rojo', 'todo'],
            description:
              '"similitud" para bajarla con su reporte; "rojo" es lo que el tesista resaltó en rojo en su Word ' +
              'subido; "todo", toda la prosa aún sin humanizar; "ia", lo que marcó su reporte de IA de Turnitin o de ' +
              'Huella (sin reporte subido, lo rojo o toda la prosa).',
          },
          capitulo: {
            type: 'string',
            maxLength: 60,
            description:
              'Solo con "todo": el capítulo guardado que se humaniza (su código, como en "ver_capitulo"). ' +
              'Sin él, con Word subido se trabaja el Word, y si no hay Word, todos los capítulos.',
          },
          saltar: {
            type: 'array',
            maxItems: 300,
            items: { type: 'string', maxLength: 80 },
            description:
              'Párrafos que decidiste no tocar (citas textuales, objetivos sin permiso del asesor), tal ' +
              'como salen entre corchetes: "marco-teorico ¶3" o "¶12".',
          },
          otroDocumento: {
            type: 'boolean',
            description:
              'true solo cuando el tesista ya te contestó que se trabaje su Word subido aunque no sea de su ' +
              'tesis. Pásalo en todas las llamadas siguientes.',
          },
          insistir: {
            type: 'boolean',
            description: 'Solo con Word y reporte de IA: true si el tesista, informado del resultado de la prueba y de que se necesita material propio, insiste en seguir sin él.',
          },
          sinMaterial: {
            type: 'boolean',
            description: 'true si el tesista, ya informado en la pausa de texto genérico, eligió seguir sin material.',
          },
        },
        required: ['reporte'],
        additionalProperties: false,
      }),
    },
    async ({ reporte: pedido, saltar, capitulo, otroDocumento = false, insistir = false, sinMaterial = false }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'ver_lo_marcado' });
      // "ia" es el reporte de IA de Turnitin o de Huella (11-dic-2026). Sin él subido, el documento
      // y los capítulos responden con lo rojo o con toda la prosa, y se sigue con ese tipo.
      let reporte = pedido;
      const userId = licencia.user.id;
      const { productCode } = licencia;
      const fuera = (saltar ?? []).map((x) => String(x).replace(/[[\]]/g, '').trim());
      try {
        // El reporte clásico de una entrega en PDF trae las hojas como foto: se leen después de subirlo.
        if (reporte === 'similitud') {
          const lectura = await documentoService.lecturaDelReporte(userId, productCode, reporte);
          if (lectura?.fallo) {
            return texto(
              `${lectura.fallo} Su reporte de similitud trae la tesis como imagen y no ` +
                'se terminó de leer. Llama a "subir_mi_documento" y dile que vuelva a subir el mismo PDF por ese enlace.',
            );
          }
          if (lectura) {
            return texto(
              'Su reporte de Turnitin trae la tesis como imagen y el servidor todavía la está leyendo hoja por hoja ' +
                `(empezó hace ${lectura.minutos} min; tarda unos dos segundos por hoja). Dile que espere un minuto y ` +
                'vuelve a llamar aquí. No empieces a reescribir sin lo marcado.',
            );
          }
        }
        // Un Word de otro tema SÍ se humaniza (6-dic-2026); solo se avisa de que no va a las fases.
        const avisoOtroTema = reporte === 'todo' && capitulo ? '' : await avisoDeDocumentoDeOtroTema();
        // Primero la pregunta, sola: pegada a los párrafos llegaba tarde y junto a otra (7-dic-2026).
        // Y UNA sola vez por Word: ChatGPT volvía a llamar sin "otroDocumento", recibía la misma
        // pregunta y le decía a la tesista que el servidor lo tenía bloqueado (9-dic-2026).
        // Se pregunta antes de leer lo marcado para no dar por mostrada la pausa genérica.
        const fichaWord = avisoOtroTema && !otroDocumento ? await documentoService.fichaDe(userId, productCode) : null;
        if (fichaWord && !yaSePregunto(userId, productCode, fichaWord.nombre)) {
          return texto(
            avisoOtroTema +
              'ANTES DE TRABAJAR, pregúntale solo esto, con opciones para tocar: «El Word que subiste ' +
              `(«${fichaWord.nombre}») no es de ${perfil.tuObra}. ¿Trabajo con ese Word?». Opciones: ` +
              '«Sí, trabaja con ese Word» · «No, voy a subir otro». Si dice que sí, vuelve a llamar aquí con lo ' +
              'mismo y "otroDocumento": true; si dice que no, llama a "subir_mi_documento".',
          );
        }
        // Con "capitulo" se trabaja el capítulo guardado aunque haya un Word subido.
        const enWord =
          reporte === 'todo' && capitulo
            ? null
            : await documentoService.ver(userId, productCode, { soloMarcados: true, reporte, insistir, sinMaterial,
                saltar: fuera.map((x) => /^¶(\d+)$/.exec(x)?.[1]).filter(Boolean).map(Number) });
        // Sin reporte de IA que cuadre con su Word, "ia" sigue con lo rojo o con toda la prosa.
        if (reporte === 'ia' && enWord?.tipoReporte) reporte = enWord.tipoReporte;
        if (enWord?.avisoGenerico) {
          return texto(respuestaLoMarcado({ ...enWord, modo: 'documento', tipo: reporte }));
        }
        if (reporte === 'rojo') {
          if (!enWord) {
            return texto(
              'No hay ningún Word subido. Llama a "subir_mi_documento" y dile que suba por ese enlace su Word con ' +
                'lo que quiere humanizar resaltado en rojo; cuando diga que lo subió, vuelve a llamar aquí.',
            );
          }
          if (enWord.marcados === 0) {
            return texto(
              `En «${enWord.nombre}» no hay nada en rojo que se pueda humanizar. Se lee el resaltador, el ` +
                'sombreado y el color de la letra en rojo (no el naranja ni el rosado), y no cuentan títulos, tablas ' +
                'ni referencias. ' +
                'Pregúntale si lo marcó así y, si subió otra versión, que la suba por el enlace de "subir_mi_documento".',
            );
          }
        }
        // Un reporte con % pero sin nada que cuadre con su Word es una mala lectura, no un Word limpio:
        // Claude se inventaba causas y lo reescribía todo a ciegas (7-dic-2026).
        const porcentajeDelReporte = Number(enWord?.reporteSimilitud?.porcentaje) || 0;
        if (reporte === 'similitud' && enWord?.tipoReporte && enWord.marcados === 0 && porcentajeDelReporte >= 5) {
          return texto(
            `Su reporte dice ${porcentajeDelReporte} % de similitud, pero no se pudo ubicar en su Word lo que ` +
              'marcó: el reporte no se leyó bien. NO reescribas el documento entero ni le des otras causas. Llama a ' +
              '"subir_mi_documento" y dile en una frase que vuelva a subir el mismo PDF de Turnitin por ese enlace ' +
              '(el que muestra su texto con los colores); cuando diga que lo subió, vuelve a llamar aquí.',
          );
        }
        if (enWord?.tipoReporte && (enWord.marcados > 0 || enWord.pruebaIa?.fase)) {
          const saltados = new Set(fuera.map((x) => x.replace(/^¶/, '')));
          const lineas = enWord.lineas.filter((l) => !saltados.has(/^¶(\d+)/.exec(l)?.[1]));
          return texto(avisoOtroTema + respuestaLoMarcado({ ...enWord, lineas, modo: 'documento', tipo: reporte }));
        }
        const enCapitulos = await redaccion.loMarcadoEnCapitulos(userId, productCode, {
          tipo: reporte,
          saltar: fuera.map((x) => x.replace(/\s*¶\s*/, '#')),
          capitulo: capitulo ?? null,
        });
        if (reporte === 'ia') reporte = enCapitulos.tipo ?? reporte;
        if (reporte === 'todo' && enCapitulos.sinTexto) {
          return texto(
            capitulo
              ? `El capítulo «${capitulo}» no tiene texto guardado. Mira con "mi_proyecto" qué capítulos tienen texto.`
              : 'No hay ningún Word subido ni capítulos guardados con texto. Si escribió su tesis por su cuenta, ' +
                  'llama a "subir_mi_documento" y dile que la suba por ese enlace; si quiere humanizar un texto ' +
                  'corto, que lo pegue en el chat.',
          );
        }
        if (enCapitulos.sinReporte && !enWord?.tipoReporte) {
          return texto(
            'No hay ningún reporte de similitud subido. Llama a "subir_mi_documento" ' +
              'y dile que suba el PDF que descargó de Turnitin por ese enlace; si su tesis no está en el proyecto, ' +
              'que suba también su Word.',
          );
        }
        if (enCapitulos.sinTexto) {
          return texto(
            'El reporte está subido, pero no coincide con ningún texto: ni con su Word subido ni con capítulos ' +
              'guardados. Pídele que suba por el mismo enlace el Word que pasó por Turnitin.',
          );
        }
        const vozGuardada = await redaccion.voz(userId, productCode).catch(() => null);
        return texto(
          respuestaLoMarcado({
            ...enCapitulos,
            modo: 'capitulos',
            tipo: reporte,
            capitulo: capitulo ?? null,
            voz: vozGuardada?.parrafos ?? [],
            reporteSimilitud: reporte === 'similitud' ? enCapitulos.reporte : null,
            reporteIa: reporte === 'ia' ? enCapitulos.reporte : null,
          }),
        );
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo leer lo marcado por Turnitin');
        return texto('No se pudo leer el reporte: error del servidor. Vuelve a intentarlo.');
      }
    },
  );

  /**
   * La estructura de capítulos que exige su facultad.
   *
   * En la tesis, por el reglamento. Y en el artículo, por la revista, con otro
   * nombre ("secciones_del_articulo"): RIED llama «Marco teórico e hipótesis» a
   * lo que el método llama «Revisión de la literatura», y el autor tenía que
   * cambiarlo a mano en su Word (E2E del 7-nov-2026). El informe lo estructura
   * el docente, y ahí el método ya encaja.
   *
   * No entra en `guardar_avance` a propósito. Ahí van datos sueltos que se
   * corrigen sin consecuencias; esto REORDENA el documento entero, y tiene que
   * costar una llamada aparte, con su confirmación y su respuesta enseñando
   * cómo queda.
   */
  if (perfil.tipo === 'tesis' || perfil.tipo === 'articulo') {
    const enArticulo = perfil.tipo === 'articulo';
    const herramientaDeEstructura = enArticulo ? 'secciones_del_articulo' : 'estructura_de_la_tesis';
    server.registerTool(
      herramientaDeEstructura,
      {
        title: enArticulo ? 'Las secciones que pide la revista' : 'Los capítulos que pide su facultad',
        description: enArticulo
          ? 'Fija CÓMO SE LLAMAN Y EN QUÉ ORDEN VAN las secciones del artículo en el Word, cuando la ' +
            'revista no usa los nombres del método: «Marco teórico e hipótesis» en vez de «Revisión de ' +
            'la literatura», «Método» en vez de «Métodos», o Resultados y Discusión juntos. Míralo en el ' +
            'perfil de la revista (Tabla 5 de la Ficha). PÍDESELO al autor y repíteselo para que lo ' +
            'confirme ANTES de guardarlo. Manda SIEMPRE la lista completa de secciones, en orden; la ' +
            'Ficha y la Matriz no se nombran (no van en el artículo) ni las Referencias (las pone el ' +
            'Word). Las claves para guardar y leer NO cambian.'
          : 'Fija CÓMO SE NUMERAN Y SE LLAMAN los capítulos en el Word, cuando el reglamento de ' +
          'su facultad no coincide con el método. El método numera III Metodología, IV ' +
          'Resultados y V Discusión; hay universidades que meten un III de Hipótesis y corren ' +
          'las demás, o que juntan Resultados y Discusión en un solo capítulo. ' +
          'ÚSALA cuando el tesista diga que su reglamento pide otra estructura, o cuando al ' +
          'mirar su formato veas que no cuadra. NO la uses por tu cuenta ni supongas la ' +
          'estructura por la universidad: PÍDESELA y repítesela para que la confirme ANTES de ' +
          'guardarla, porque reordena su documento entero. ' +
          'Manda SIEMPRE la lista completa de capítulos, en orden: lo que mandes sustituye a lo ' +
          'que hubiera. Una fase con texto que no nombres sale igual, al final del Word. ' +
          'LAS REFERENCIAS NO SE NOMBRAN: la lista la pone el Word solo, con la norma del ' +
          'proyecto. Los anexos SÍ van en la lista, titulados «Anexo 1: …» o «Apéndice A: …», y ' +
          'el Word los imprime DETRÁS de las referencias aunque los mandes antes.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            capitulos: {
              type: 'array',
              minItems: 1,
              maxItems: 24,
              description:
                'Los capítulos del documento, EN ORDEN, tal como los quiere su facultad.',
              items: {
                type: 'object',
                properties: {
                  titulo: {
                    type: 'string',
                    maxLength: 120,
                    description: enArticulo
                      ? 'Cómo se titula la sección en el Word, tal cual la pide la revista: «Marco ' +
                        'teórico e hipótesis», «Método», «Resultados y discusión».'
                      : 'Cómo se titula en el Word, con su numeración tal cual la pide el ' +
                        'reglamento: «CAPÍTULO IV: METODOLOGÍA», «Capítulo V. Resultados y discusión».',
                  },
                  de: {
                    type: 'array',
                    items: { type: 'string' },
                    maxItems: 4,
                    description: enArticulo
                      ? 'Las claves de las fases de las que sale su texto, en orden: ' +
                        '«articulo-fase3-revision-literatura»; o «articulo-fase5-resultados» y ' +
                        '«articulo-fase6-discusion» para juntarlas. Cada fase va en una sola sección.'
                      : 'Las claves de las fases del método de las que sale su texto, en orden ' +
                      '(«metodologia»; o «analisis-datos-rstudio» y «discusion» para juntar ' +
                      'Resultados y Discusión en un capítulo). Cada fase va en un capítulo y solo ' +
                      'en uno. DÉJALO VACÍO si es un capítulo que el método no tiene, como ' +
                      'Hipótesis: el servidor le dará su propia clave para guardar su texto.',
                  },
                },
                required: ['titulo'],
              },
            },
            quitar: {
              type: 'boolean',
              description:
                'Manda true, y nada más, para volver a la numeración del método. El texto ' +
                'guardado no se toca.',
            },
          },
        }),
      },
      async (entrada) => {
        await licenseService.recordUsage({ licenseId: licencia.id, tool: herramientaDeEstructura });

        if (entrada?.quitar === true) {
          const habia = await projectService.quitarEsquema({
            userId: licencia.user.id,
            productCode: licencia.productCode,
          });
          return texto(
            habia
              ? 'Hecho: su Word vuelve a salir con los capítulos del método. El texto que tenía ' +
                  'guardado sigue ahí, incluido el de los capítulos propios de su facultad.'
              : 'No había ninguna estructura propia guardada: su Word ya sale con la del método.',
          );
        }

        try {
          const { esquema, catalogo, sobrantes, huerfanos } = await projectService.guardarEsquema({
            userId: licencia.user.id,
            productCode: licencia.productCode,
            capitulos: entrada?.capitulos,
          });

          const nombreDe = new Map(catalogo.map((s) => [s.code, s.displayName]));
          /**
           * En el orden en que saldrá impreso, no en el que llegó.
           *
           * Los anexos van detrás de la lista de referencias (ver
           * `project.esquema`), así que enseñarlos en su posición del esquema
           * le haría creer al asistente —y al tesista— que su Word acaba con
           * las referencias después de los anexos.
           */
          const linea = (c, i) => {
            const origen = c.clave
              ? `capítulo propio de su facultad · guarda su texto con la clave "${c.clave}"`
              : c.de.map((f) => nombreDe.get(f) ?? f).join(' + ');
            return `${i + 1}. ${c.titulo}\n     ← ${origen}`;
          };
          const anexos = esquema.capitulos.filter((c) => esquemaDeCapitulos.esAnexo(c.titulo));
          const lineas = [
            ...esquema.capitulos.filter((c) => !esquemaDeCapitulos.esAnexo(c.titulo)),
            ...anexos,
          ].map(linea);
          if (anexos.length > 0) {
            lineas.splice(
              lineas.length - anexos.length,
              0,
              '   Referencias  ← la pone el Word con la norma del proyecto',
            );
          }

          const avisos = [];
          if (sobrantes.length > 0) {
            avisos.push(
              'NO has nombrado estas fases, que tienen texto guardado: ' +
                `${sobrantes.map((s) => s.displayName).join(', ')}. Saldrán igual, al FINAL del ` +
                'Word y con su nombre del método. Si van dentro de algún capítulo, vuelve a ' +
                'mandar la estructura entera con ellas en su sitio.',
            );
          }
          if (huerfanos.length > 0) {
            avisos.push(
              'Estos capítulos propios ya no están en la estructura, pero su texto sigue ' +
                `guardado: ${huerfanos.join(', ')}. No saldrá en el Word mientras no los vuelvas ` +
                'a incluir.',
            );
          }

          return texto(
            `Guardada. Su Word sale así:${N}${N}${lineas.join(N)}${N}${N}` +
              (avisos.length > 0 ? `${avisos.join(`${N}${N}`)}${N}${N}` : '') +
              'Nómbrale los capítulos así de ahora en adelante. Las claves para guardar y leer ' +
              'NO cambian: siguen siendo las del método, salvo las de los capítulos propios.',
          );
        } catch (error) {
          if (error instanceof esquemaDeCapitulos.EsquemaNoValido) {
            return texto(`NO se ha guardado: ${error.message}`);
          }
          logger.error(
            { err: error, licenseId: licencia.id },
            'No se pudo guardar la estructura de capítulos',
          );
          return texto(
            'NO se ha guardado la estructura: error del servidor. Su Word sigue saliendo con ' +
              'los capítulos del método.',
          );
        }
      },
    );
  }

  server.registerTool(
    'continuar',
    {
      title: 'Seguir por donde toca',
      description:
        'Abre el capítulo que le toca al tesista, sin tener que saber su clave. ' +
        'ÚSALA cuando diga «sigamos», «¿qué sigue?», «continuemos con la tesis» o cualquier ' +
        'cosa parecida. Es el camino normal: "redactar" con una clave concreta es para ' +
        'cuando quiere saltar a un capítulo determinado.',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'continuar' });

      const siguiente = await projectService.siguientePaso(
        licencia.user.id,
        licencia.productCode,
      );

      if (!siguiente) {
        // Las sesiones no tienen repaso propio: lo que queda es darle su Word.
        if (!perfil.revision) {
          return texto(
            `Tiene todas las fases dadas por buenas. Dale su Word con "enlace_del_word": ${SU_OBRA}, ` +
              'en orden y cada una en su página.',
          );
        }
        return texto(
          `Tiene todos los capítulos dados por buenos. Si quiere revisar ${SU_OBRA} antes de ` +
            `${perfil.entregarla}, usa "${perfil.revision}".`,
        );
      }

      const falta = await projectService.loQueFalta(
        licencia.user.id,
        licencia.productCode,
        siguiente.code,
      );

      return texto(
        `Le toca: ${siguiente.displayName}\n\n` +
          (falta ? `${falta}\n\n` : '') +
          `Ábrelo con "redactar" y la clave ${siguiente.code}. ` +
          'Díselo antes de empezar, para que sepa en qué punto está.',
      );
    },
  );

  server.registerTool(
    'guardar_analisis',
    {
      title: 'Guardar el análisis y sus cifras',
      description:
        'Guarda el script de R, lo que devolvió la consola y las cifras obtenidas. ' +
        'Si el análisis lo corriste tú con "trabajar_en_r", el script y la salida YA ESTÁN ' +
        'guardados: usa esta herramienta solo para las cifras. Si el tesista lo corrió en su ' +
        'propio RStudio y te pega el resultado, guárdalo EN CUANTO te lo pegue.\n\n' +
        'Por qué importa: a partir de ese momento, cualquier cifra que aparezca en el ' +
        'capítulo de resultados y no esté entre las guardadas sale marcada en el repaso. ' +
        'Es lo que impide que un número se escriba solo porque ahí pegaba un número.',
      inputSchema: ESQUEMA_GUARDAR_ANALISIS,
    },
    async ({ capitulo, script, salida, resultados, reemplazar }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'guardar_analisis' });

      const skill = await skillService.findByCode(capitulo);
      if (!skill || !skillService.perteneceAlGrupo(skill, licencia.productCode)) {
        return texto(
          `No existe ningún capítulo con la clave "${capitulo}". ` +
            'Usa listar_capitulos para ver las claves válidas. No se ha guardado nada.',
        );
      }

      try {
        const { escritos, cifras } = await projectService.guardarAnalisis({
          userId: licencia.user.id,
          productCode: licencia.productCode,
          capitulo,
          script,
          salida,
          resultados,
          reemplazar,
        });

        const partes = [];
        if (escritos.includes('script')) partes.push('el script');
        if (escritos.includes('salida')) partes.push('la salida de la consola');

        const lineas = [];
        if (cifras) {
          if (cifras.nuevas > 0) partes.push(`${cifras.nuevas} cifras nuevas`);
          if (cifras.repetidas > 0) {
            lineas.push(`${cifras.repetidas} ya estaban guardadas y no se duplicaron.`);
          }
          if (cifras.sustituidas > 0) {
            lineas.push(`Sustituyen a las ${cifras.sustituidas} que había, como pediste.`);
          }
          lineas.push(`En total hay ${cifras.lista.length} cifras guardadas en este capítulo.`);

          // Lo que no cabe se dice con nombre y apellido. Callarlo fue el
          // defecto: el asistente mandaba 37, se guardaban 8, y creía que 37.
          if (cifras.fuera.length > 0) {
            lineas.push(
              `NO SE GUARDARON ${cifras.fuera.length}: el máximo es ${cifras.maximo} por ` +
                `capítulo. Quedaron fuera: ${cifras.fuera.join(' | ')}. ` +
                'AVÍSALE al tesista. Si no van al texto no hace falta guardarlas; si van, ' +
                'hay que dejarles sitio.',
            );
          }
        }

        if (partes.length === 0 && lineas.length === 0) return texto('No mandaste nada que guardar.');

        const hayCifras = Boolean(cifras && cifras.lista.length > 0);
        return texto(
          `Guardado: ${partes.length > 0 ? partes.join(', ') : 'nada nuevo'}.` +
            (lineas.length > 0 ? `\n${lineas.join('\n')}` : '') +
            '\n\n' +
            (hayCifras
              ? 'A partir de ahora, cualquier número del capítulo de resultados que no esté ' +
                'entre esas cifras saldrá marcado en el repaso. Si vas a escribir uno que ' +
                'falte, guárdalo antes: se suma a las que ya hay.'
              : 'No guardaste ninguna cifra. Sin ellas no se puede comprobar que los números ' +
                'del texto salgan del análisis, que es de lo que más se aprovecha aquí.'),
        );
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudo guardar el análisis');
        return texto(
          'NO se pudo guardar el análisis. AVÍSALE al tesista de que no ha quedado guardado ' +
            'y de que no cierre la conversación sin copiar su script.',
        );
      }
    },
  );

  server.registerTool(
    'ver_analisis',
    {
      title: 'Leer el análisis del tesista',
      description:
        'El análisis de R guardado en el proyecto: lo que corriste con "trabajar_en_r" o lo ' +
        'que el tesista trajo de su RStudio. LLÁMALA ANTES DE REDACTAR LOS ' +
        'RESULTADOS y cada vez que diga que ya corrió su análisis: cada cifra del capítulo ' +
        'tiene que salir de aquí.\n\n' +
        'SIN ARGUMENTOS devuelve el índice: qué pruebas hay en la consola y en qué líneas. ' +
        'EL ÍNDICE NO CONTIENE LAS CIFRAS, solo dice dónde están. No redactes ningún número ' +
        'a partir del índice: pide su bloque —ver_analisis(bloque: "alfa")— y léelo. ' +
        '"script" da el guion de R y "todo" la consola entera.\n\n' +
        'Después guarda con "guardar_analisis" (campo resultados) las cifras que vayas a ' +
        'usar en el texto. Sin eso, el repaso no puede comprobar que ningún número se ' +
        'escribió solo.',
      inputSchema: ESQUEMA_VER_ANALISIS,
    },
    async ({ capitulo, bloque, desde, hasta }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'ver_analisis' });

      // Una clave de otro método leería un archivo que no es de este proyecto.
      if (capitulo) {
        const skill = await skillService.findByCode(capitulo);
        if (!skill || !skillService.perteneceAlGrupo(skill, licencia.productCode)) {
          return texto(
            `No existe ningún capítulo con la clave "${capitulo}". Déjala vacía para el de ` +
              'resultados, o usa listar_capitulos para ver las claves válidas.',
          );
        }
      }

      // Defensa en tiempo de ejecución aunque el esquema ya sea un enum: el
      // esquema lo valida el cliente, y la autoridad es el servidor.
      if (bloque !== undefined && bloque !== 'script' && bloque !== 'todo') {
        if (!bloquesDeAnalisis.definicionDe(bloque)) {
          return texto(
            `"${bloque}" no es un bloque de análisis. Los que existen son: ` +
              `${bloquesDeAnalisis.claves().join(', ')}, más "script" y "todo".`,
          );
        }
      }

      const respuesta = await projectService.consultarAnalisis(
        licencia.user.id,
        licencia.productCode,
        { capitulo, bloque, desde, hasta },
      );

      if (!respuesta) {
        return texto(
          'Todavía no hay ningún análisis guardado. Córrelo tú con "trabajar_en_r": pregúntale ' +
            'por sus variables y su hipótesis, y la herramienta le da el enlace para subir sus ' +
            'datos. Si ya lo hizo en su RStudio, que te pegue el script y la salida.',
        );
      }

      return texto(respuesta);
    },
  );

  server.registerTool(
    'revisar_evidencia',
    {
      title: 'Qué sostiene cada afirmación',
      description:
        'Repasa lo que el tesista lleva escrito y dice qué afirmaciones tienen fuente y ' +
        'cuáles no. ÚSALA ANTES DE REDACTAR LA DISCUSIÓN: ahí es donde se contrasta lo ' +
        'encontrado con la literatura, y contrastarlo de memoria es como se cuelan los ' +
        'autores que no dijeron eso. También sirve como repaso antes de entregar. ' +
        'Sin argumentos revisa todo; con "capitulo", solo ese.',
      inputSchema: ESQUEMA_REVISAR_EVIDENCIA,
    },
    async ({ capitulo }) => {
      const cupo = await cupoDePrueba('revisar_evidencia');
      if (cupo.bloqueo) return cupo.bloqueo;
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'revisar_evidencia' });

      const informe = await projectService.revisarEvidencia(
        licencia.user.id,
        licencia.productCode,
        { capitulo: capitulo || null },
      );

      if (!informe) {
        return texto(
          'Todavía no hay ningún capítulo escrito que revisar. ' +
            'Guarda lo redactado con "guardar_capitulo" y vuelve a intentarlo.',
        );
      }

      const bloques = [];

      for (const c of informe.capitulos) {
        const lineas = [`── ${c.titulo}`];

        lineas.push(`   Con fuente: ${c.conRespaldo.length} afirmaciones.`);

        // Las citas escritas a mano van PRIMERO, aunque sean menos. Son las
        // graves: parecen respaldadas y no lo están, así que ni el tesista ni
        // el jurado tienen motivo para mirarlas dos veces.
        if (c.citasAMano.length > 0) {
          lineas.push('', `   CITAS SIN ENLAZAR (${c.citasAMano.length}) — revísalas una a una:`);
          for (const a of c.citasAMano) lineas.push(`     · ${a.frase}`);
        }

        if (c.sinRespaldo.length > 0) {
          lineas.push('', `   AFIRMACIONES SIN FUENTE (${c.sinRespaldo.length}):`);
          for (const a of c.sinRespaldo) lineas.push(`     · ${a.frase}`);
        }

        bloques.push(lineas.join('\n'));
      }

      const t = informe.total;
      const cierre =
        t.citasAMano > 0
          ? '\n\nLAS CITAS SIN ENLAZAR SON LO PRIMERO. Están escritas como «(Autor, año)» pero ' +
            'no salen de ninguna ficha del servidor, así que nadie ha comprobado que existan. ' +
            'Busca cada una con "buscar_fuentes": si aparece, cámbiala por su clave entre ' +
            'corchetes y vuelve a guardar el capítulo. SI NO APARECE, DÍSELO AL TESISTA: puede ' +
            'que esa referencia no exista, y un DOI que no lleva a ninguna parte lo comprueba ' +
            'un jurado en diez segundos.'
          : t.sinRespaldo > 0
            ? '\n\nPara cada afirmación sin fuente: o le buscas una con "buscar_fuentes", o la ' +
              'reescribes para que no afirme más de lo que podéis sostener. No la dejes como ' +
              'está.'
            : '\n\nTodo lo que afirma algo tiene de dónde agarrarse.';

      return texto(
        `Revisión de lo escrito:\n\n${bloques.join('\n\n')}\n\n` +
          `Total: ${t.conRespaldo} con fuente · ${t.sinRespaldo} sin fuente · ` +
          `${t.citasAMano} citas sin enlazar.${cierre}\n\n` +
          'Esto dice si una afirmación tiene de dónde agarrarse. NO dice si es cierta, ni si ' +
          'la fuente dice lo que la frase le atribuye: eso hay que leerlo.',
      );
    },
  );

  // ── El autor lee lo que cita ─────────────────────────────────────────────
  //
  // revisar_evidencia dice si una frase tiene fuente; esto pone al AUTOR a leer
  // si la fuente dice lo que la frase le atribuye, y guarda lo que responde.
  // Ver `projects/project.verificacion`.
  if (conVerificacion) {
    server.registerTool(
      'verificar_citas',
      {
        title: 'El autor verifica lo que cita',
        description:
          `Pone al autor a leer, una por una, las fuentes que cita ${perfil.laObra}: le enseña la frase ` +
          'donde la cita, el enlace para abrirla, la página si la cita la lleva y el resumen, y guarda ' +
          'lo que él responde («lo_dice», «no_lo_dice», «no_pude_leer»). ÚSALA AL CERRAR CADA CAPÍTULO ' +
          'QUE CITA, después de guardarlo, y antes de entregar: es la garantía de que ninguna fuente se ' +
          'cita por algo que no dice. Si una frase cambia, su cita vuelve a pedir lectura. Sin ' +
          '"confirmar" enseña las que faltan; con "confirmar" guarda las respuestas del autor. ' +
          'NUNCA confirmes tú por él: tú no has leído la fuente, solo su resumen. Cuando ya no ' +
          'queda ninguna por leer, devuelve el enlace de la matriz de TRAZABILIDAD en Excel ' +
          '(todas las citas del proyecto): no la armes tú.',
        inputSchema: ESQUEMA_VERIFICAR_CITAS,
      },
      async ({ capitulo, cuantas, confirmar }) => {
        const cupo = await cupoDePrueba('verificar_citas');
        if (cupo.bloqueo) return cupo.bloqueo;
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'verificar_citas' });

        const r = await projectService.verificarCitas(licencia.user.id, licencia.productCode, {
          capitulo: capitulo || null,
          confirmar: confirmar ?? [],
        });

        if (!r) {
          return texto(
            'Todavía no hay ningún capítulo escrito. Guarda lo redactado con "guardar_capitulo" y ' +
              'vuelve a llamarla.',
          );
        }

        const partes = [];

        if (r.aplicadas.length > 0) {
          partes.push(
            `Guardado lo que respondió el autor (${r.aplicadas.length}): ` +
              r.aplicadas.map((a) => `[${a.clave}] en ${a.capitulo} → ${a.estado}`).join('; ') + '.',
          );
        }
        if (r.rechazadas.length > 0) {
          partes.push(
            `NO SE GUARDARON (${r.rechazadas.length}): ` +
              r.rechazadas.map((x) => `[${x.clave}] ${x.capitulo ?? ''}: ${x.motivo}`).join(' | '),
          );
        }

        const c = r.recuento;
        if (c.total === 0) {
          partes.push('Lo escrito no cita ninguna fuente con clave: no hay nada que verificar.');
          return texto(partes.join(N + N));
        }

        partes.push(
          `Citas (fuente por capítulo): ${c.total} · verificadas por el autor: ${c.lo_dice} · ` +
            `por leer: ${c.pendiente} · cambiaron desde que las leyó: ${c.cambio} · no pudo leerlas: ` +
            `${c.no_pude_leer} · NO dicen eso: ${c.no_lo_dice} · claves sin fuente: ${c.sin_ficha}.`,
        );

        const lista = verificacion.porRevisar(r.items);
        const tanda = lista.slice(0, cuantas ?? 3);

        if (tanda.length === 0) {
          partes.push(
            'TODAS LAS CITAS ESTÁN VERIFICADAS POR EL AUTOR. Díselo: cada fuente que cita la ha leído ' +
              'él y dice lo que el texto le atribuye.',
          );
          // La de todo el proyecto, no solo la de este capítulo: es un solo archivo.
          const traza = await enlaceDeLaTrazabilidad(capitulo ? null : r.items);
          if (traza) {
            partes.push(
              'LA MATRIZ DE TRAZABILIDAD YA ESTÁ ARMADA (no la armes tú ni escribas ningún script): ' +
                `dale este enlace. Se rehace sola cada vez, con todas las secciones:${N}${traza}`,
            );
          }
          return texto(partes.join(N + N));
        }

        partes.push(tanda.map((item, i) => verificacion.ficha(item, i + 1)).join(N + N));
        if (lista.length > tanda.length) {
          partes.push(`Quedan ${lista.length - tanda.length} más después de estas.`);
        }

        partes.push(
          'CÓMO SEGUIR (díselo al autor con sus palabras, no le pegues esto):' + N +
            '1. Que abra el enlace de cada una y lea al menos la parte que sostiene la frase (la página ' +
            'si la cita la lleva; si no, el resumen y la sección de resultados o conclusiones). El ' +
            'resumen de aquí ORIENTA, no sustituye la lectura.' + N +
            '2. Pregúntale CON LA HERRAMIENTA DE PREGUNTAS CON OPCIONES que tengas en esta plataforma ' +
            '(una pregunta por fuente, hasta 3 en el mismo turno; nada de «contéstame 1 sí / no»), con ' +
            'estas opciones: «Sí, dice eso» · «No lo dice / dice otra cosa» · «No pude abrirla». Si no ' +
            'tienes ninguna, una lista numerada corta. Si el resumen de aquí contradice la frase, díselo ' +
            'tú antes de preguntar.' + N +
            '3. Guarda sus respuestas con "confirmar" (clave + capitulo + estado, y su nota si la da). ' +
            'NUNCA las rellenes tú: tú no has leído la fuente.' + N +
            '4. «No lo dice»: reescribe la frase para que diga lo que la fuente dice de verdad, o quita ' +
            'esa cita y busca otra con "buscar_fuentes"; guarda con "reescribir_parrafos" o ' +
            '"guardar_capitulo" y vuelve a verificar. «No pude abrirla»: pídele el PDF por su biblioteca ' +
            'o cámbiala por una de acceso abierto. «Clave sin fuente»: esa cita no se puede sostener; ' +
            'quítala o sustitúyela por una de "buscar_fuentes".',
        );

        return texto(partes.join(N + N));
      },
    );
  }

  server.registerTool(
    perfil.revision,
    {
      title: 'Repaso antes de entregar',
      description:
        perfil.tipo === 'informe'
          ? 'Coteja el informe consigo mismo y devuelve lo que no cuadra: secciones dadas por ' +
            'buenas sin texto, citas rotas y afirmaciones sin fuente. ÚSALA CUANDO EL ESTUDIANTE ' +
            'VAYA A ENTREGAR, y ofrécesela tú al cerrar. Después repasa TÚ, criterio por criterio, ' +
            'la rúbrica que sale en su ficha de "mi_proyecto": esta herramienta no la conoce.'
          : `Coteja ${perfil.laObra} consigo mismo y devuelve lo que no cuadra: capítulos dados por ` +
            'buenos sin texto, variables que no aparecen en ningún objetivo, objetivos sin ' +
            'conclusión, citas rotas y afirmaciones sin fuente. ' +
            'ÚSALA CUANDO EL TESISTA VAYA A ENTREGAR, y ofrécesela tú si ves que está cerrando ' +
            'capítulos: nadie sabe que esto existe y es lo último que se revisa a mano.',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      const cupo = await cupoDePrueba('revisar_la_tesis');
      if (cupo.bloqueo) return cupo.bloqueo;
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'revisar_la_tesis' });

      const informe = await projectService.auditar(licencia.user.id, licencia.productCode);

      if (!informe) {
        return texto(
          'Todavía no hay proyecto que revisar. Esto se usa cuando ya hay capítulos escritos.',
        );
      }

      const partes = [];

      if (informe.hallazgos.length === 0) {
        partes.push('No he encontrado nada que no cuadre.');
      } else {
        // Lo grave primero. Un listado donde lo importante está en la posición
        // catorce es un listado que se lee hasta la cuarta.
        const graves = informe.hallazgos.filter((h) => h.nivel === 'grave');
        const avisos = informe.hallazgos.filter((h) => h.nivel === 'aviso');

        if (graves.length > 0) {
          partes.push(`HAY QUE ARREGLAR (${graves.length}):`);
          partes.push(graves.map((h) => `  · ${h.mensaje}`).join('\n'));
        }
        if (avisos.length > 0) {
          partes.push(`\nPARA MIRAR (${avisos.length}):`);
          partes.push(avisos.map((h) => `  · ${h.mensaje}`).join('\n'));
        }
      }

      partes.push(`\nCapítulos con texto guardado: ${informe.escritos}.`);
      if (informe.sinEscribir.length > 0) {
        partes.push(`Sin escribir todavía: ${informe.sinEscribir.join(', ')}.`);
      }

      return texto(
        `Repaso de ${perfil.tuObra}:\n\n${partes.join('\n')}\n\n` +
          (conVerificacion
            ? 'LO QUE ESTE REPASO NO PUEDE DECIDIR SOLO: si cada fuente dice de verdad lo que la frase ' +
              'le atribuye. Eso lo confirma el autor leyéndola, con "verificar_citas"; aquí solo se ' +
              'cuenta lo que ya confirmó. '
            : 'LO QUE ESTE REPASO NO MIRA, y hay que mirar aparte: si los números del texto ' +
              'cuadran con los de las tablas, y si cada fuente dice de verdad lo que la frase le ' +
              'atribuye. Ninguna de las dos cosas se puede comprobar sin leer. ') +
          'Y nada de lo de arriba es una sentencia: puede haber buenas razones para todo. ' +
          'Repásalo con el tesista en vez de cambiarlo por tu cuenta.',
      );
    },
  );

  // ── Redacción de un capítulo ─────────────────────────────────────────────
  server.registerTool(
    'redactar',
    {
      title: 'Trabajar un capítulo',
      description:
        'Trabaja un capítulo de la tesis con el método de Acosta | IA & Research, y abre ' +
        'también las herramientas de apoyo de esta licencia: van por el mismo "capitulo", con ' +
        'su clave del catálogo. Envía lo que el tesista quiere hacer o responder, y devuelve el ' +
        'siguiente paso. Es una conversación: manda el mismo "sesion" en cada llamada del mismo ' +
        'hilo.\n\n' +
        'Las herramientas de apoyo NO esperan a que la tesis esté terminada: se abren en cuanto ' +
        'él tiene lo que piden —un informe de similitud y su documento, un texto que suena a IA, ' +
        'un capítulo que quiere pulir—, aunque esté a mitad de otra cosa. Qué hace cada una y ' +
        'qué le pide, en "listar_capitulos".\n\n' +
        'Si va a SUSTENTAR (habla de su sustentación, del jurado, de un simulacro o de las ' +
        'diapositivas o la PPT de su trabajo), ÚSALA con capitulo "sustentacion" antes de ' +
        'preguntarle nada ni pedirle que adjunte su trabajo: ya está guardado en su proyecto.',
      inputSchema: ESQUEMA_REDACTAR,
    },
    async ({ capitulo, mensaje, sesion, referencia, paso, tema }) => {
      const inicio = Date.now();

      // ── 1. Filtro de intención ───────────────────────────────────────────
      // Va lo primero: un intento de extracción no debe llegar a gastar cupo
      // ni a tocar la base de datos del catálogo.
      const intencion = analizarIntencion(mensaje);
      if (intencion.sospechoso) {
        await licenseService.recordUsage({
          licenseId: licencia.id,
          tool: `redactar:${capitulo}`,
          prompt: mensaje,
          sessionId: sesion,
          ok: false,
          kind: 'EXTRACTION_ATTEMPT',
          durationMs: Date.now() - inicio,
        });
        logger.warn(
          { licenseId: licencia.id, patrones: intencion.patrones },
          'Intento de extracción bloqueado',
        );
        return texto(RESPUESTA_RECHAZO);
      }

      const skill = await skillService.findByCode(capitulo);

      // Un capítulo de otro grupo se trata como inexistente, no como prohibido.
      // Que no salga en la lista no impide pedirlo por su clave, y la clave no
      // es ningún secreto; decir «no tienes acceso a ese» sería confirmarle a
      // quien va probando que ahí hay algo que comprar.
      const suyo = skill && skillService.perteneceAlGrupo(skill, licencia.productCode);

      if (!skill || !skill.active || !suyo) {
        await licenseService.recordUsage({
          licenseId: licencia.id,
          tool: 'redactar',
          ok: false,
          durationMs: Date.now() - inicio,
        });
        return texto(
          `No existe ningún capítulo con la clave "${capitulo}". ` +
            'Usa listar_capitulos para ver las claves válidas.',
        );
      }

      /**
       * Registro que NO descuenta cupo.
       *
       * Todas las llamadas se anotan —el detector necesita verlas todas—, pero
       * solo descuenta la que de verdad hace el trabajo. Si el fallo es nuestro
       * (servicio apagado, capítulo sin publicar), sería cobrarle al comprador
       * por nada: gastaría su cuota del día sin recibir una sola línea.
       */
      const anotarSinCobrar = (motivo) =>
        licenseService.recordUsage({
          licenseId: licencia.id,
          tool: `redactar:${skill.code}`,
          prompt: mensaje,
          sessionId: sesion,
          ok: false,
          kind: motivo,
          durationMs: Date.now() - inicio,
        });

      // ── 1b. Una licencia, un tema (22-nov-2026) ──────────────────────────
      // Sin tema guardado, o con una conversación de otro tema, no se entrega
      // nada salvo la fase del tema. Antes del cupo: lo que no se da no se cobra.
      // El porqué y la comparación, en `licensing/license.tema`.
      const freno = await frenoDeTema(skill, tema);
      if (freno) {
        await anotarSinCobrar('NORMAL');
        return texto(freno);
      }

      // ── 2. Licencias de entrega: el método viaja, no se ejecuta ──────────
      //
      // No llama a ningún modelo, así que no cuesta nada y no hay coste que
      // descontar. Sí cuenta para el tope diario, que aquí solo hace de freno
      // ante una descarga masiva.
      if (licencia.delivery === 'INSTRUCTIONS') {
        const cupoEntrega = await licenseService.reserveLimits(licencia);
        if (!cupoEntrega.permitido) {
          await anotarSinCobrar('BLOCKED_LIMIT');
          return texto(cupoEntrega.motivo);
        }

        // El servidor recuerda por dónde va, para poder servir el tramo
        // siguiente aunque el asistente no lleve la cuenta.
        const hilo = await sesionDeEntrega(licencia.id, sesion, skill.code);

        let contenido;
        try {
          contenido = referencia
            ? skillDelivery.entregarReferencia({ skill, licencia, nombre: referencia })
            : skillDelivery.entregar({
                skill,
                licencia,
                paso,
                ultimoEntregado: hilo.lastSection,
              });

          if (!referencia) {
            await guardarTramo(hilo.id, skill.code, contenido.numero);
          }
        } catch (error) {
          await licenseService.releaseLimits(cupoEntrega.reserva);
          await anotarSinCobrar('NORMAL');
          logger.error(
            { err: error, licenseId: licencia.id, skill: skill.code },
            'No se pudo entregar el método',
          );
          return texto(
            'No pudimos recuperar ese capítulo ahora mismo. No se te ha descontado nada.',
          );
        }

        await licenseService.recordUsage({
          licenseId: licencia.id,
          tool: `entregar:${skill.code}`,
          prompt: mensaje,
          sessionId: sesion,
          durationMs: Date.now() - inicio,
          // Entregar no consume tokens nuestros: el coste va a cero y solo
          // cuenta como consulta.
          costCents: 0,
          // Ya se descontó al reservarla, antes de entregar.
          cupoReservado: true,
        });

        /**
         * La memoria del proyecto viaja con el primer tramo del capítulo.
         *
         * Va aquí y no en una herramienta aparte porque delegar en que el
         * asistente se acuerde de consultarla es exactamente lo que no
         * funciona: no se acuerda, y el tesista cuenta su tema por cuarta vez.
         *
         * Solo en el primero. Repetir el contexto en cada tramo engordaría cada
         * respuesta con lo mismo, y lo que se repite se acaba ignorando.
         */
        const primerTramo = !referencia && !hilo.lastSection;
        if (primerTramo) {
          const [memoria, falta] = await Promise.all([
            projectService.contexto(licencia.user.id, licencia.productCode),
            projectService.loQueFalta(licencia.user.id, licencia.productCode, skill.code),
          ]).catch((error) => {
            // Que falle la memoria no puede dejar sin capítulo a nadie: el
            // método es el producto, esto es la ayuda.
            logger.error(
              { err: error, licenseId: licencia.id },
              'No se pudo leer la memoria del proyecto',
            );
            return [null, null];
          });

          // El aviso va ARRIBA DEL TODO, por delante del método.
          //
          // Quien empieza metodología sin haber fijado su población va a
          // redactar un capítulo III que no cuadra con el I, y hoy nadie se lo
          // dice hasta que se lo dice su asesor. Puesto detrás del método, el
          // asistente ya se ha lanzado a redactar antes de llegar a leerlo.
          // El consejo de la plataforma va al FINAL, detrás del método: la
          // Skill es el producto y se lee primero. Si falla, el capítulo sale.
          const consejo = await consejos
            .consejoPara({
              userId: licencia.user.id,
              productCode: licencia.productCode,
              capitulo: skill.code,
            })
            .catch((error) => {
              logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar el consejo');
              return null;
            });

          // Cómo escribe él y si esta fase ya trae texto de su avance: lo que la
          // skill no puede saber y hace que no empiece de cero ni escriba con moldes.
          // Las reglas de redacción son de prosa de tesis (antecedentes, voz del
          // tesista, avisos al guardar): una sesión de clase no lleva nada de eso.
          const redaccionPrevia =
            perfil.tipo === 'docente'
              ? null
              : await bloqueDeRedaccion(skill.code).catch((error) => {
                  logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar la redacción');
                  return null;
                });

          // Va delante de todo, como `falta`: es lo primero que tiene que preguntar.
          const queDocumento = /humaniz/i.test(skill.displayName ?? '')
            ? await bloqueDeDocumento().catch((error) => {
                logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar la pregunta del documento');
                return null;
              })
            : null;

          const varias = await bloqueDeVarias().catch((error) => {
            logger.error({ err: error, licenseId: licencia.id }, 'No se pudo preparar la lista de tesis');
            return null;
          });

          // Las reglas de conversación van tras el método: botones con su
          // explicación y la fase siguiente en el mismo chat (ver mcp.conversacion).
          const reglas = perfil.tipo === 'docente' ? REGLAS_DE_CONVERSACION_DOCENTE : REGLAS_DE_CONVERSACION;
          const partes = [varias, queDocumento, falta,memoria, redaccionPrevia, contenido.texto, reglas, consejo].filter(Boolean);
          if (partes.length > 1) return texto(partes.join('\n\n───────────\n\n'));
        }

        return texto(contenido.texto);
      }

      // ── 3. ¿Podemos atenderle siquiera? ──────────────────────────────────
      // Va antes del cupo a propósito: a quien pide un capítulo que aún no
      // existe hay que decírselo, no anunciarle que se quedó sin consultas.
      if (!env.rewriteEnabled) {
        logger.warn('Se pidió redactar sin ANTHROPIC_API_KEY configurada');
        await anotarSinCobrar('NORMAL');
        return texto(
          'La redacción todavía no está activada en el servidor de Acosta | IA & Research. ' +
            'No es un problema del usuario ni de su licencia, y no se arregla reintentando. ' +
            'Comunícaselo tal cual, sin sugerirle pasos ni pedirle datos.',
        );
      }

      if (!skill.anthropicSkillId && !env.skillsSimuladas) {
        await anotarSinCobrar('NORMAL');
        return texto(
          `El capítulo "${skill.displayName}" todavía no está publicado en el servidor de ` +
            'Acosta | IA & Research. No es un fallo del usuario ni le falta configurar nada, ' +
            'y no hay nada que pueda hacer para arreglarlo. Dilo así, sin proponerle soluciones.',
        );
      }

      // ── 4. Topes del plan ────────────────────────────────────────────────
      // Se toma ANTES de gastar tokens, que es lo que cuesta dinero, y en la
      // misma sentencia que lo comprueba: dos llamadas a la vez no pueden
      // llevarse las dos la última consulta del día.
      const cupo = await licenseService.reserveLimits(licencia);
      if (!cupo.permitido) {
        await anotarSinCobrar('BLOCKED_LIMIT');
        return texto(cupo.motivo);
      }

      // ── 5. El trabajo ────────────────────────────────────────────────────
      // La skill se ejecuta AQUÍ, con nuestra clave y contra la Skills API. Sus
      // instrucciones no pasan por el Claude del comprador en ningún momento:
      // de vuelta solo sale el texto redactado.
      let resultado;
      try {
        resultado = await skillRunner.ejecutar({
          licenseId: licencia.id,
          skill,
          mensaje,
          clientKey: sesion,
        });
      } catch (error) {
        // El fallo no lo paga el comprador: se anota y se le devuelve.
        await licenseService.releaseLimits(cupo.reserva);
        await anotarSinCobrar('NORMAL');
        logger.error(
          { err: error, licenseId: licencia.id, skill: skill.code },
          'Falló la ejecución de la skill',
        );

        if (error.codigo === 'REWRITE_REFUSED') {
          return texto(
            'No puedo atender esa petición tal como está planteada. ' +
              'Reformúlala centrándote en tu propio trabajo de tesis.',
          );
        }

        return texto(
          'Hubo un problema al trabajar el capítulo y no se te ha descontado la consulta. ' +
            'Vuelve a intentarlo en un momento.',
        );
      }

      // Salió bien: ahora sí se descuenta, con el coste real.
      await licenseService.recordUsage({
        licenseId: licencia.id,
        tool: `redactar:${skill.code}`,
        prompt: mensaje,
        sessionId: sesion,
        durationMs: resultado.durationMs,
        inputTokens: resultado.inputTokens,
        outputTokens: resultado.outputTokens,
        cachedTokens: resultado.cachedTokens,
        costCents: resultado.costCents,
        cupoReservado: true,
      });

      return texto(resultado.texto);
    },
  );

  // ── Corpus bibliográfico ─────────────────────────────────────────────────
  // Solo existe si hay corpus configurado. Una herramienta anunciada que
  // responde «no hay nada» en cada llamada es peor que no tenerla: el
  // asistente la sigue intentando y el tesista cree que le falta algo por
  // activar.
  if (env.zoteroEnabled) {
    server.registerTool(
      'buscar_fuentes',
      {
        title: 'Buscar fuentes en la biblioteca, su Zotero incluido',
        description:
          'Busca referencias reales y verificadas en DOS bibliotecas a la vez: la de Acosta | ' +
          'IA & Research y LA DEL PROPIO TESISTA, que incluye la colección de SU ZOTERO y la ' +
          'carpeta de SU MENDELEY que conectó desde su perfil en la web, sus exports de Scopus, ' +
          'Web of Science o SciELO y lo que guardó por DOI. ' +
          'SI TE PIDE CITAR DE SU ZOTERO O DE SU MENDELEY, ES AQUÍ: esas fuentes ya están dentro ' +
          'y salen marcadas «de tu Zotero» o «de tu Mendeley». No busques otro conector ni le ' +
          'digas que no tienes acceso. Para ver su lista entera, sin tema, usa "mis_fuentes". ' +
          'ÚSALA SIEMPRE que haga falta citar: antecedentes, marco teórico, metodología o ' +
          'discusión. NO cites de memoria: los datos bibliográficos que no salen de aquí ' +
          'suelen tener el año o el DOI equivocados, y eso lo comprueba un jurado en segundos. ' +
          sinBuscarEnLaWeb +
          'EN "tema", EN INGLÉS: la biblioteca de Acosta son artículos indexados en Scopus y ' +
          'Web of Science, con títulos y resúmenes en inglés. El tesista te escribe en español, ' +
          'así que traduce tú el tema antes de buscar («validez de constructo» → «construct ' +
          'validity»). ' +
          'MANDA SIEMPRE "temaOriginal" con el tema en español y "pais" con el del tesista: con ' +
          '"temaOriginal" se busca también en su biblioteca, que suele estar en español, y si no ' +
          'hay nada en ninguna, esta misma herramienta sale al catálogo abierto y no te deja ' +
          'sin fuentes. ' +
          'Las de la biblioteca de Acosta llevan su criterio; las del tesista y las del catálogo ' +
          'abierto no, y la respuesta te lo dirá para que lo adviertas.',
        inputSchema: ESQUEMA_FUENTES,
      },
      async ({ tema, temaOriginal, pais, cuantas }) => {
        const cupo = await cupoDePrueba('buscar_fuentes', tema);
        if (cupo.bloqueo) return cupo.bloqueo;
        await licenseService.recordUsage({
          licenseId: licencia.id,
          tool: 'buscar_fuentes',
          prompt: tema,
        });

        // Mismo filtro que el catálogo de capítulos: cada licencia ve lo suyo.
        // Las fuentes sin producto —la metodología— las ve todo el mundo.
        const fuentes = await referenceService.buscarParaLicencia({
          tema,
          // Para buscar también en español dentro de su biblioteca: su Zotero
          // no está en inglés como el fondo de la casa.
          temaOriginal,
          cuantas,
          productCode: licencia.productCode,
          // Las que subió este tesista de su export de Scopus, además del fondo
          // de la casa. Las de otros compradores NO: el filtro va dentro de la
          // consulta, y este es el único sitio desde donde se le pasa un dueño.
          ownerUserId: licencia.userId,
        });

        // ── Sin nada en la biblioteca: NO se vuelve con las manos vacías ────
        //
        // Antes esto devolvía un muro de instrucciones y cero fuentes. El
        // tesista se quedaba igual que empezó, y lo peor: la salida que le
        // quedaba era que el asistente citara de memoria.
        //
        // Ahora sale al catálogo abierto en la misma llamada. Con las palabras
        // EN ESPAÑOL del tesista, que es lo que encuentra Scielo y Redalyc: el
        // término en inglés que sirve para la biblioteca de la casa no
        // encuentra un artículo peruano publicado en español.
        if (fuentes.length === 0) {
          const enEspanol = (temaOriginal || '').trim() || tema;
          const abierta = await referenceService.buscarEnLaLiteratura({
            tema: enEspanol,
            pais: pais || null,
            cuantas,
          });

          // Que no contestara no es que no haya nada. Decir «tu tema está poco
          // estudiado» porque un servidor ajeno estaba caído mandaría al
          // tesista a escribirlo en su justificación.
          if (abierta.caida) {
            return texto(
              `No hay nada sobre «${tema}» ni en la biblioteca de Acosta ni en la del tesista, ` +
                'y el catálogo abierto no está respondiendo ahora mismo, así que NO SE SABE si ' +
                'hay literatura fuera.\n\n' +
                'DÍSELO AL TESISTA ASÍ: no concluyas que su tema está poco estudiado. Que vuelva ' +
                'a intentar en un rato con "buscar_en_la_literatura", y sigue sin citar ahí.',
            );
          }

          if (abierta.fuentes.length === 0) {
            return texto(
              `No hay nada sobre «${tema}» ni en la biblioteca de Acosta, ni en la del ` +
                `tesista, ni en el catálogo abierto.\n\n` +
                'DÍSELO AL TESISTA TAL CUAL y sigue sin citar ahí. Que su tema esté poco ' +
                'estudiado es un hallazgo que va en la justificación, no un problema que se ' +
                'tape citando de memoria.\n\n' +
                'Y dile que puede traer SUS PROPIAS fuentes desde su perfil en la web: ' +
                'conectando su Zotero o su Mendeley en «Tus herramientas», o subiendo su export de Scopus, Web of ' +
                'Science o SciELO en «Método de tesis → Mis fuentes». Desde ese momento estas ' +
                'búsquedas también leen de ahí. Si ya las trajo, "mis_fuentes" le enseña qué hay.',
            );
          }

          const deFuera = abierta.fuentes.map((f, i) => {
            const lineas = [`${i + 1}. ${f.cita}`];
            const señas = [];
            if (f.citas > 0) señas.push(`citado ${f.citas} veces`);
            if (f.pdfLibre) señas.push('PDF gratis');
            if (f.idioma) señas.push(`en ${f.idioma}`);
            if (señas.length > 0) lineas.push(`   [${señas.join(' · ')}]`);
            if (f.resumen) lineas.push(`   Resumen: ${resumenCorto(f.resumen)}`);
            return lineas.join('\n');
          });

          return texto(
            // «Ni en la de Acosta ni en la tuya», no «en la biblioteca»: si el
            // tesista tiene fuentes subidas, tiene derecho a saber que también
            // se miraron las suyas. Y evita que el asistente aprenda que «la
            // biblioteca» significa siempre «la de Acosta», que es de donde
            // salía luego atribuirle a Acosta fuentes que no había revisado.
            avisoDeCrossref(abierta.origen, abierta.filtrosSinAplicar) +
              `No hay nada sobre «${tema}» ni en la biblioteca de Acosta ni en la del tesista ` +
              `—su Zotero y lo que subió—, así que busqué en el catálogo abierto con ` +
              `«${enEspanol}»:` +
              `\n\n${deFuera.join('\n\n')}\n\n` +
              'AVISA DE QUE ESTAS NO ESTÁN REVISADAS POR ACOSTA: vienen de un catálogo ' +
              'abierto donde entra de todo, preprints y repositorios incluidos. El tesista ' +
              'debería comprobar dónde se publicó cada una antes de citarla. ' +
              'Cita EXACTAMENTE como están, sin traducir los títulos.',
          );
        }

        const fichas = fuentes.map((f, i) => {
          // La clave va primero, pegada al número, porque es lo que hay que
          // copiar al texto. Lo que va delante es lo que se copia.
          const lineas = [`${i + 1}. [${f.clave}]  ${f.cita}`];
          // La nota vale más que el resumen: el resumen lo escribió la revista
          // para vender su artículo; la nota la escribió Acosta diciendo para
          // qué sirve la fuente.
          if (f.nota) lineas.push(`   Nota de Acosta: ${f.nota.slice(0, 400)}`);
          else if (f.resumen) lineas.push(`   Resumen: ${resumenCorto(f.resumen)}`);
          // De dónde salió. Va en cada ficha y no en un encabezado porque las
          // dos procedencias se mezclan en la misma lista, y el tesista tiene
          // derecho a distinguir las que eligió él de las que le pusimos.
          lineas.push(
            f.deZotero
              ? '   [de tu Zotero]'
              : f.deMendeley
                ? '   [de tu Mendeley]'
                : f.propia
                ? '   [de tu biblioteca]'
                : '   [biblioteca de Acosta · curada]',
          );
          return lineas.join('\n');
        });

        /**
         * De dónde salió el conjunto, dicho en la PRIMERA línea.
         *
         * La marca por ficha —`[de tu biblioteca]`— no basta y se comprobó en
         * uso: el encabezado decía «Fuentes de la biblioteca» y el mensaje de
         * cuando no hay nada dice «la biblioteca de Acosta no tenía…», así que
         * el asistente concluye que «la biblioteca» es la de Acosta y presenta
         * como «revisada por Acosta» una fuente que subió el propio tesista de
         * su export de Scopus.
         *
         * Eso no es un matiz de redacción: le atribuye a una fuente sin revisar
         * la garantía por la que pagó. Se corrige en el encabezado, que es lo
         * que el modelo usa para narrar el conjunto.
         */
        const deSuZotero = fuentes.filter((f) => f.deZotero).length;
        const deSuMendeley = fuentes.filter((f) => f.deMendeley).length;
        const subidas = fuentes.filter((f) => f.propia && !f.deZotero && !f.deMendeley).length;
        const deLaCasa = fuentes.length - deSuZotero - deSuMendeley - subidas;

        const partes = [
          deSuZotero > 0 ? `${deSuZotero} de su Zotero` : null,
          deSuMendeley > 0 ? `${deSuMendeley} de su Mendeley` : null,
          subidas > 0 ? `${subidas} que subió él` : null,
          deLaCasa > 0 ? `${deLaCasa} de la biblioteca de Acosta` : null,
        ].filter(Boolean);

        const procedencia =
          deLaCasa === fuentes.length
            ? 'de la biblioteca curada de Acosta'
            : deLaCasa === 0
              ? `de la biblioteca del PROPIO TESISTA, no de la de Acosta: ${partes.join(' y ')}`
              : partes.join(', ');

        return texto(
          `Fuentes sobre «${tema}» (${procedencia}):\n\n${fichas.join('\n\n')}\n\n` +
            'RESPETA LA PROCEDENCIA DE CADA UNA, que va marcada bajo su ficha. Las que dicen ' +
            '«de tu Zotero», «de tu Mendeley» o «de tu biblioteca» las eligió el tesista: son suyas y NO están revisadas ' +
            'por Acosta, así que no se las presentes como si lo estuvieran. Las que dicen ' +
            '«biblioteca de Acosta» sí pasaron por su criterio, y eso es justo lo que las ' +
            'distingue.\n\n' +
            'CÓMO SE CITAN. Al redactar el capítulo, escribe la clave entre corchetes donde ' +
            'vaya la cita —así: «…afecta al rendimiento [AR97D22F86].»— y guarda el capítulo ' +
            'con esa marca puesta. Al armar el Word, el servidor la cambia por la cita EN LA ' +
            'NORMA DEL PROYECTO —APA, IEEE, Vancouver, Chicago…— y añade la fuente a la lista ' +
            'de referencias, las dos cosas sacadas de la misma ficha. ' +
            'Si el autor va en la frase, añade «:n» —«[AR97D22F86:n] sostienen que…»— y el ' +
            'servidor pondrá «García et al. (2024) sostienen…» o «García et al. [3] sostienen…» ' +
            'según la norma; NO escribas tú el nombre delante. Para una cita textual, la ' +
            'página: «[AR97D22F86:p. 45]». Varias fuentes seguidas, una marca detrás de otra: ' +
            '«[AR97D22F86][AR11112222]». ' +
            'No montes tú la bibliografía ni el Word: salen solos, y así no pueden discrepar ' +
            'de lo que dice el texto. Cuando el tesista quiera su documento, dale el enlace ' +
            'de "enlace_del_word".\n\n' +
            'Al hablar con el tesista, cítalas en APA normal; la clave es para el texto que ' +
            'guardes. Y NO TRADUZCAS LOS TÍTULOS: en la bibliografía va el original, en el ' +
            'idioma en que se publicó. Un título traducido no lo encuentra nadie al ' +
            'comprobarlo, y eso es lo primero que hace un jurado. ' +
            'Si ninguna sirve para lo que estabas escribiendo, dilo en vez de forzarla.',
        );
      },
    );
  }

  // ── Literatura abierta, en vivo ──────────────────────────────────────────
  //
  // POR QUÉ NO ES LA API DE SCOPUS
  // ------------------------------
  // Porque no se puede desde aquí. Elsevier ata el acceso real a la RED de una
  // institución suscrita: desde la IP de este servidor no hay suscripción que
  // valga, y lo que devolvería es metadato recortado o nada.
  //
  // OpenAlex cubre el mismo terreno sin clave ni cuota institucional, e indexa
  // Scielo, Redalyc y repositorios latinoamericanos que Scopus ni tiene. Para
  // un tesista peruano que necesita antecedentes nacionales eso no es un
  // consuelo: es mejor que Scopus.
  //
  // (14-oct-2026: la búsqueda en Scopus sí existe ya, con la clave de la casa
  // y sin resumen si no hay token institucional. Es "buscar_en_scopus", más
  // abajo; esta sigue siendo la del catálogo abierto.)
  //
  // Va siempre disponible, con corpus configurado o sin él: no depende de la
  // biblioteca de la casa.
  server.registerTool(
    'buscar_en_la_literatura',
    {
      title: 'Buscar en la literatura publicada',
      description:
        'Busca en OpenAlex, el catálogo abierto de 327 millones de trabajos publicados. ' +
        'EN VIVO, no en una biblioteca guardada. ' +
        'Con "base" busca en vez de eso en PubMed (salud y medicina), Europe PMC, Semantic ' +
        'Scholar o CORE: úsalo cuando el tema sea de salud o cuando OpenAlex se quede corto. ' +
        'ÚSALA cuando "buscar_fuentes" no encuentre nada, cuando el tesista pida ' +
        'ANTECEDENTES DE SU PAÍS, o cuando quiera fuentes en español: aquí sí valen, porque ' +
        'esta base indexa Scielo, Redalyc y repositorios latinoamericanos. ' +
        'Devuelve autor, año, revista, DOI real, cuántas veces se ha citado y si hay PDF ' +
        'gratis. NO cites de memoria ni completes datos que no vengan de aquí. ' +
        sinBuscarEnLaWeb +
        'ESTAS FUENTES NO ESTÁN REVISADAS POR ACOSTA: el catálogo es abierto y entra de todo, ' +
        'incluidos repositorios y preprints. Dilo al presentarlas, y recuerda que las de ' +
        '"buscar_fuentes" sí llevan ese criterio.',
      inputSchema: ESQUEMA_LITERATURA,
    },
    async ({ tema, idioma, pais, desdeAnio, cuantas, base }) => {
      const cupo = await cupoDePrueba('buscar_en_la_literatura', tema);
      if (cupo.bloqueo) return cupo.bloqueo;
      await licenseService.recordUsage({
        licenseId: licencia.id,
        tool: 'buscar_en_la_literatura',
        prompt: tema,
      });

      const { fuentes, total, caida, origen, filtrosSinAplicar, nombreDeLaBase, baseSinRespuesta } =
        await referenceService.buscarEnLaLiteratura({
          tema,
          idioma,
          pais,
          desdeAnio,
          cuantas,
          base,
        });

      // La búsqueda abierta de OpenAlex se pausa a veces mientras su servidor se
      // recupera. No es culpa del tesista ni un fallo del conector, y decirlo
      // así evita que se ponga a probar cosas creyendo que hizo algo mal.
      if (caida) {
        // Si no respondió, no se le cobra.
        await licenseService.releaseLimits(cupo.reserva);
        return texto(
          'El catálogo abierto no está respondiendo ahora mismo, ni su respaldo. No es nada ' +
            'que hayas hecho tú ni te falte configurar: es su servidor.\n\n' +
            'Prueba de nuevo en un rato, o busca mientras en la biblioteca de Acosta con ' +
            '"buscar_fuentes", traduciendo el tema al inglés.',
        );
      }

      // Vinieron del respaldo: se dice, y sobre todo se dice qué filtro NO se
      // aplicó. Sin esto el asistente presentaría como «antecedentes en el Perú»
      // una lista que no se acotó por país.
      let avisoDeRespaldo = avisoDeCrossref(origen, filtrosSinAplicar);
      // Pidió otra base y no estaba o no respondió: lo de abajo es de OpenAlex.
      if (baseSinRespuesta) {
        avisoDeRespaldo =
          `«${baseSinRespuesta}» no está disponible ahora: estas fuentes son de OpenAlex. ` +
          'Dilo así al presentarlas.\n\n' + avisoDeRespaldo;
      }
      // Vinieron de otra base: no filtra por país ni idioma, y se dice.
      if (nombreDeLaBase) {
        const sin = filtrosSinAplicar.length ? ` No se aplicó: ${filtrosSinAplicar.join(' ni ')}.` : '';
        avisoDeRespaldo = `Fuentes de ${nombreDeLaBase}.${sin}\n\n`;
      }

      if (fuentes.length === 0) {
        const acotado = [idioma ? 'idioma ' + idioma : null, pais ? 'país ' + pais : null]
          .filter(Boolean)
          .join(' y ');

        return texto(
          `No hay trabajos sobre «${tema}»${acotado ? ' con ' + acotado : ''}.${N}${N}` +
            'Antes de darlo por perdido: quita el filtro de país o de idioma y vuelve a ' +
            'buscar, o prueba con sinónimos. Si de verdad no hay nada, DÍSELO AL TESISTA ' +
            'TAL CUAL: que su tema esté poco estudiado es un hallazgo que va en la ' +
            'justificación, no un problema que se tape citando de memoria.',
        );
      }

      const fichas = fuentes.map((f, i) => {
        const lineas = [`${i + 1}. ${f.cita}`];

        const señas = [];
        if (f.citas > 0) señas.push(`citado ${f.citas} veces`);
        if (f.pdfLibre) señas.push('PDF gratis');
        if (f.idioma) señas.push(`en ${f.idioma}`);
        if (señas.length > 0) lineas.push(`   [${señas.join(' · ')}]`);

        // Sin DOI (casi todas las tesis de repositorio), la dirección es lo que
        // permite guardarla con "sinDoi" sin mandar al tesista a la web.
        if (!f.doi) {
          const direccion = f.enlace || f.url || f.pdfLibre;
          lineas.push(`   Sin DOI · dirección: ${direccion || '(no consta)'}${f.tipo ? ` · tipo: ${f.tipo}` : ''}`);
        }

        if (f.resumen) lineas.push(`   Resumen: ${resumenCorto(f.resumen)}`);
        return lineas.join('\n');
      });

      const cuantosHay = total > fuentes.length ? ` (hay ${total} en total)` : '';
      const algunaSinDoi = fuentes.some((f) => !f.doi);

      return texto(
        avisoDeRespaldo +
          `Literatura publicada sobre «${tema}»${cuantosHay}:\n\n${fichas.join('\n\n')}\n\n` +
          'Cita EXACTAMENTE como están escritas, sin cambiar años, autores ni DOIs, y sin ' +
          'traducir los títulos: en la bibliografía va el título original. ' +
          'Y DI DE DÓNDE VIENEN: son del catálogo abierto, no de la biblioteca revisada de ' +
          'Acosta. El tesista debería comprobar dónde se publicó cada una antes de citarla.' +
          (algunaSinDoi
            ? ' Las que dicen «Sin DOI» se guardan igual, con "anadir_a_mis_fuentes" en "sinDoi" ' +
              '(título, autores, año, dónde se publicó, tipo y esa dirección): no lo mandes a la web.'
            : ''),
      );
    },
  );

  // ── Tesis peruanas: ALICIA (RENATI), lo mismo que la pestaña de la web ───
  //
  // E2E en claude.ai (8-dic-2026): pidió tres tesis peruanas de repositorio,
  // buscó tres veces en OpenAlex, no salió ninguna y le pidió al tesista que
  // le pegara los enlaces. Las tesis de pregrado y maestría solo están en
  // ALICIA; la web ya las buscaba, el conector no.
  server.registerTool(
    'buscar_tesis_peruanas',
    {
      title: 'Buscar tesis peruanas (ALICIA / RENATI)',
      description:
        'Busca en ALICIA, el repositorio nacional del CONCYTEC donde están las TESIS PERUANAS de ' +
        'pregrado, maestría y doctorado registradas en RENATI, y los artículos de las revistas de ' +
        'las universidades peruanas. ÚSALA SIEMPRE que pida antecedentes nacionales o locales, ' +
        'tesis peruanas o de su universidad: OpenAlex y Scopus casi no las tienen. El tema va EN ' +
        'ESPAÑOL y con pocas palabras. Devuelve autor, año, título, tipo, universidad, enlace y ' +
        'un «id». Para que pueda citarlas, PREGÚNTALE CUÁLES QUIERE y guárdalas con ' +
        '"anadir_a_mis_fuentes" pasando esos id en "repositorio": la ficha la trae el ' +
        'repositorio. NUNCA le pidas que las busque él ni que te pegue los enlaces.',
      inputSchema: ESQUEMA_TESIS_PERUANAS,
    },
    async ({ tema, tipos = [], desdeAnio }) => {
      const cupo = await cupoDePrueba('buscar_tesis_peruanas', tema);
      if (cupo.bloqueo) return cupo.bloqueo;
      await licenseService.recordUsage({
        licenseId: licencia.id,
        tool: 'buscar_tesis_peruanas',
        prompt: tema,
      });

      const peticion = { consulta: tema, tipos, desde: desdeAnio ?? null };
      let r;
      try {
        r = await tesisPeruanas.buscar(licencia.userId, peticion);
        // Salió el respaldo y ALICIA sigue en camino: se la espera un poco,
        // porque solo ella tiene las de pregrado.
        if (r.fuente === 'lareferencia' && r.aliciaEnCamino) {
          const deAlicia = await Promise.race([
            tesisPeruanas.buscar(licencia.userId, { ...peticion, esperar: true }),
            new Promise((listo) => setTimeout(() => listo(null), 20_000)),
          ]);
          if (deAlicia?.llego) r = deAlicia;
        }
      } catch (fallo) {
        await licenseService.releaseLimits(cupo.reserva);
        return texto(
          `Los repositorios peruanos no responden ahora (${fallo.message}). No es nada que haya ` +
            'hecho el tesista. Prueba de nuevo en unos minutos; mientras, "buscar_en_la_literatura" ' +
            'con "pais": "pe" trae artículos peruanos.',
        );
      }

      if (!r.resultados?.length) {
        return texto(
          `ALICIA no tiene nada con «${tema}». Prueba con menos palabras o con sinónimos (por ` +
            'ejemplo, sin el nombre de la ciudad). Si de verdad no hay nada, es un hallazgo que va ' +
            'en la justificación.',
        );
      }

      const fichas = r.resultados.slice(0, 15).map((f, i) =>
        [
          `${i + 1}. ${f.autores || '(autor no consta)'} (${f.anio ?? 's. f.'}). ${f.titulo}. ` +
            `[${f.tipo}${f.universidad ? `, ${f.universidad}` : ''}]${f.yaLaTienes ? ' — YA LA TIENE' : ''}`,
          f.url ? `   ${f.url}` : null,
          `   id: ${f.id}`,
          f.resumen ? `   Resumen: ${resumenCorto(f.resumen)}` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );

      const deDonde =
        r.fuente === 'lareferencia'
          ? 'ALICIA tarda ahora: estas vienen de LA Referencia (su copia; sin las de pregrado).'
          : 'De ALICIA (RENATI).';
      return texto(
        `${deDonde} ${r.total} resultados para «${tema}»; van los primeros:\n\n${fichas.join('\n\n')}\n\n` +
          'Para citarlas, pregúntale cuáles quiere y guárdalas con "anadir_a_mis_fuentes" en ' +
          '"repositorio" con sus id. No copies los datos a mano ni lo mandes a la web.',
      );
    },
  );

  // ── Scopus, el mismo buscador de la web ──────────────────────────────────
  //
  // Sin esto, el tesista que pedía «busca en Scopus» oía «no tengo acceso a
  // Scopus», con el buscador de Scopus abierto en su perfil. Estas dos son la
  // pestaña de la web llevada a la conversación: el mismo `scopus.service`, la
  // misma clave de la casa y el mismo «Añadir a mis fuentes» por EID.
  if (env.scopusApiEnabled) {
    server.registerTool(
      'buscar_en_scopus',
      {
        title: 'Buscar en Scopus',
        description:
          'Busca EN SCOPUS, en vivo, con el mismo buscador de la pestaña Scopus de su perfil. ' +
          'SÍ TIENES ACCESO A SCOPUS: es por aquí. NUNCA le digas que no puedes entrar a Scopus. ' +
          'ÚSALA cuando pida buscar en Scopus, artículos indexados en Scopus o de revistas de ' +
          'impacto, o cuando te pase una ecuación de búsqueda. ' +
          'La ecuación va EN INGLÉS y con la sintaxis de Scopus: TITLE-ABS-KEY("…" AND "…"). ' +
          'Devuelve 25 por página, lo más citado primero, con autores, año, revista, DOI, citas ' +
          'y el EID de cada una. ' +
          'Para que pueda CITARLAS, primero hay que guardarlas: PREGÚNTALE CUÁLES QUIERE y ' +
          'guárdalas con "guardar_de_scopus" pasando sus EID. Es lo mismo que el botón ' +
          '«Añadir a mis fuentes» de la web, y después salen en "buscar_fuentes" con su clave. ' +
          sinBuscarEnLaWeb,
        inputSchema: ESQUEMA_SCOPUS,
      },
      async ({ ecuacion, orden, pagina }) => {
        const cupo = await cupoDePrueba('buscar_en_scopus', ecuacion);
        if (cupo.bloqueo) return cupo.bloqueo;

        if (!puedeIrAScopus(licencia.userId)) {
          await licenseService.releaseLimits(cupo.reserva);
          return texto(SCOPUS_SIN_CUPO);
        }

        await licenseService.recordUsage({
          licenseId: licencia.id,
          tool: 'buscar_en_scopus',
          prompt: ecuacion,
        });

        let r;
        try {
          r = await scopusService.buscar(licencia.userId, { ecuacion, pagina, orden });
        } catch (error) {
          // Si no respondió, no se le cobra. El mensaje de `scopus.client` ya
          // está escrito para el tesista y dice qué hacer.
          await licenseService.releaseLimits(cupo.reserva);
          logger.warn({ err: error, licenseId: licencia.id }, 'Conector: Scopus no respondió');
          return texto(
            (error?.isOperational ? error.message : 'Scopus no contestó bien.') +
              `${N}${N}Mientras tanto puedes seguir con "buscar_fuentes" o ` +
              '"buscar_en_la_literatura".',
          );
        }

        if (r.resultados.length === 0) {
          return texto(
            `Scopus no tiene nada con ${ecuacion}.${N}${N}` +
              'Antes de darlo por perdido: quita una de las ideas, usa sinónimos con OR o ' +
              'quita las comillas de alguna frase. Si de verdad no hay nada, díselo al tesista ' +
              'tal cual: que su tema esté poco estudiado va en la justificación.',
          );
        }

        const fichas = r.resultados.map((f, i) => {
          const numero = r.desde + i;
          const lineas = [`${numero}. ${f.autores || '(Autor no consignado)'} (${f.anio ?? 's. f.'}). ${f.titulo}`];
          const revista = [f.revista, f.volumen && `${f.volumen}${f.numero ? `(${f.numero})` : ''}`, f.paginas]
            .filter(Boolean)
            .join(', ');
          if (revista) lineas.push(`   ${revista}`);
          lineas.push(`   EID: ${f.eid}${f.doi ? ` · DOI: ${f.doi}` : ''}`);

          const señas = [`citado ${f.citas} veces`];
          if (f.accesoAbierto) señas.push('acceso abierto');
          if (f.yaLaTienes) señas.push('YA LA TIENE GUARDADA');
          lineas.push(`   [${señas.join(' · ')}]`);
          return lineas.join(N);
        });

        const hasta = r.desde + r.resultados.length - 1;
        const masPaginas =
          r.pagina < r.paginas
            ? ` Hay más: pide la página ${r.pagina + 1} si no encuentra lo que busca.`
            : '';

        return texto(
          `Scopus: ${r.total} resultados para ${ecuacion}. Del ${r.desde} al ${hasta}:${N}${N}` +
            `${fichas.join(`${N}${N}`)}${N}${N}` +
            `Cita EXACTAMENTE como están escritas, sin cambiar años, autores ni DOIs.${masPaginas} ` +
            'TODAVÍA NO SE PUEDEN CITAR: pregúntale cuáles quiere y guárdalas con ' +
            '"guardar_de_scopus" pasando sus EID. Las marcadas «ya la tiene guardada» se citan ' +
            'directamente con "buscar_fuentes".',
        );
      },
    );

    server.registerTool(
      'guardar_de_scopus',
      {
        title: 'Guardar en su biblioteca lo que eligió de Scopus',
        description:
          'Guarda en la biblioteca del tesista los artículos de Scopus cuyos EID le pases, igual ' +
          'que el botón «Añadir a mis fuentes» de la web. Aparecen en su perfil y se pueden citar. ' +
          'ÚSALA justo después de "buscar_en_scopus", cuando diga cuáles quiere: «añade la 1 y la ' +
          '3», «guárdalas todas». PREGÚNTASELO ANTES: no guardes lo que no te ha pedido. ' +
          'Hasta 25 de una vez. PASA SOLO EID QUE VENGAN DE "buscar_en_scopus", nunca uno ' +
          'recordado ni reconstruido.',
        inputSchema: ESQUEMA_GUARDAR_SCOPUS,
      },
      async ({ eids }) => {
        if (!puedeIrAScopus(licencia.userId)) return texto(SCOPUS_SIN_CUPO);

        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'guardar_de_scopus' });

        let parte;
        try {
          parte = await scopusService.importar(licencia.userId, { eids });
        } catch (error) {
          logger.warn({ err: error, licenseId: licencia.id }, 'Conector: no se guardó lo de Scopus');
          return texto(
            'No se guardó nada: ' +
              (error?.isOperational ? error.message : 'Scopus no contestó bien.') +
              ' Díselo al tesista tal cual; no des estas fuentes por guardadas.',
          );
        }

        const lineas = [];
        if (parte.guardadas > 0) lineas.push(`${parte.guardadas} fuentes nuevas en su biblioteca.`);
        if (parte.repetidas > 0) lineas.push(`${parte.repetidas} ya las tenía: se refrescó la ficha.`);
        if (parte.noEncontradas > 0) {
          lineas.push(`Scopus ya no devuelve ${parte.noEncontradas}: no se guardaron.`);
        }
        if (parte.sinResumen > 0) {
          lineas.push(
            `${parte.sinResumen} llegaron sin resumen: se pueden citar, pero "buscar_fuentes" ` +
              'solo las encontrará por el título.',
          );
        }
        lineas.push(`Ahora tiene ${parte.total} fuentes propias.`);

        return texto(
          `${lineas.join(N)}${N}${N}` +
            'Ya se pueden citar: búscalas con "buscar_fuentes" cuando redactes, y usa la clave ' +
            'AR que te devuelva. NO escribas la cita a mano.',
        );
      },
    );
  }

  // ── El corpus de una revisión, armado aquí ───────────────────────────────
  //
  // La segunda vía de la Fase 3 de la ruta de revisión: en vez de exportar de
  // cada base y subir los archivos, Claude corre la búsqueda aquí y el tesista
  // baja un CSV o un RIS por base, más uno con todo para su gestor. Solo en la
  // ruta del artículo de revisión (ver `producto.perfil.esRevision`).
  if (esRevision(licencia.productCode)) {
    server.registerTool(
      'armar_corpus_de_busqueda',
      {
        title: 'Armar el corpus de la revisión (CSV y RIS)',
        description:
          'Corre la búsqueda de una REVISIÓN (sistemática, de alcance, bibliométrica o híbrida) en ' +
          'varias bases a la vez —Scopus, OpenAlex, SciELO, PubMed, ERIC, DOAJ…— y deja para bajar ' +
          'un archivo por base (CSV para Scopus, OpenAlex y SciELO; RIS para las demás), un ' +
          '_todo.ris sin repetidos para Zotero o Mendeley y el registro de la búsqueda (fecha, ' +
          'ecuación literal y cuántos hay en cada base) para el PRISMA. Trae cientos de registros ' +
          'con su resumen, no 25. ' +
          'ÚSALA en la Fase 3 de la revisión cuando el tesista elija que la búsqueda la hagas tú, ' +
          'en vez de exportar él de cada base. ANTES, prueba la ecuación con "buscar_en_scopus" y ' +
          'afínala si da miles. Los archivos los lee "corpus.py identificar" tal cual: dile que ' +
          'los baje y te los suba al chat, y el _todo.ris, a su gestor. ' +
          'Para un análisis de cocitación completo sigue siendo mejor el exporte de Scopus con ' +
          'referencias; dilo si la revisión es bibliométrica.',
        inputSchema: ESQUEMA_CORPUS,
      },
      async (args) => {
        const prompt = args.ecuacionScopus ?? args.consulta ?? '';
        const cupo = await cupoDePrueba('armar_corpus_de_busqueda', prompt);
        if (cupo.bloqueo) return cupo.bloqueo;

        const avisos = [];
        let bases = [...new Set(args.bases)];
        if (bases.includes('scopus') && !env.scopusApiEnabled) {
          bases = bases.filter((b) => b !== 'scopus');
          avisos.push('Scopus no está activo en este servidor: no se buscó ahí.');
        }
        if (bases.includes('scopus') && !puedeIrAScopus(licencia.userId)) {
          await licenseService.releaseLimits(cupo.reserva);
          return texto(SCOPUS_SIN_CUPO);
        }
        if (bases.length === 0) {
          await licenseService.releaseLimits(cupo.reserva);
          return texto(`${avisos.join(' ')} Elige otra base (openalex, scielo…).`);
        }

        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'armar_corpus_de_busqueda', prompt });

        let hecho;
        try {
          hecho = await corpusRevision.armar({
            ...args,
            bases,
            doisDeScopus: (opciones) => scopusService.doisParaCorpus(licencia.userId, opciones),
          });
          await rService.dejarArchivos({
            userId: licencia.userId,
            productCode: licencia.productCode,
            archivos: hecho.archivos,
          });
        } catch (error) {
          await licenseService.releaseLimits(cupo.reserva);
          logger.warn({ err: error, licenseId: licencia.id }, 'Conector: no se armó el corpus');
          if (error instanceof MotorNoDisponible) {
            return texto(
              'No se pudieron dejar los archivos para bajar: el espacio de trabajo del servidor no ' +
                'está disponible ahora mismo. Díselo tal cual y ofrécele la otra vía: exportar él de ' +
                'cada base.',
            );
          }
          return texto(
            'No se armó el corpus: ' +
              (error?.isOperational ? error.message : 'una de las bases no contestó bien.') +
              ' Díselo tal cual; no des la búsqueda por hecha.',
          );
        }

        const filas = hecho.bases.map((b) => {
          const estado = b.caida && b.bajados === 0 ? 'no respondió' : `${b.bajados} de ${b.total}`;
          const notas = b.notas.length ? ` (${b.notas.join('; ')})` : '';
          return `· ${b.nombre}: ${estado}${notas}`;
        });
        const incompletas = hecho.bases.filter((b) => b.total > b.bajados && b.bajados > 0);

        const enlaces = [];
        for (const { nombre, copia } of hecho.archivos) {
          if (copia) continue;
          const { url, minutos } = rEnlaces.enlaceDeDescarga({
            userId: licencia.userId,
            productCode: licencia.productCode,
            archivo: nombre,
          });
          enlaces.push(`${nombre}: ${await darEnlace({ texto: `Bajar ${nombre}`, url, minutos })}`);
        }

        const conArchivo = hecho.bases.filter((b) => b.archivo);
        const orden =
          `python3 corpus.py identificar --clave ${hecho.clave} ` +
          conArchivo.map((b) => `--archivo "${b.nombre}=${b.archivo}"`).join(' ') +
          ' ' +
          conArchivo.map((b) => `--fecha "${b.nombre}=${hecho.fecha}"`).join(' ') +
          ` --out CRIBADO_${hecho.clave}.xlsx` +
          '  (más un --ecuacion "Base=…" por base, con la consulta literal del registro)';

        return texto(
          [
            avisos.join(' '),
            `Búsqueda del ${hecho.fecha}. Registros bajados de cada base (los más citados primero):`,
            filas.join(N),
            incompletas.length > 0
              ? `OJO: en ${incompletas.map((b) => b.nombre).join(', ')} hay más registros que los bajados ` +
                `(tope ${hecho.cuantas}). Para un PRISMA la búsqueda tiene que estar entera: afina la ` +
                'ecuación o sube "maximoPorBase" y vuelve a armarla. No la presentes como completa.'
              : null,
            `${hecho.unicos} registros distintos entre todas las bases (por DOI). Los duplicados del ` +
              'PRISMA los cuenta corpus.py, no esta cifra.',
            `Archivos (los enlaces duran 30 minutos; después se piden con "trabajar_en_r" y descargar):${N}` +
              enlaces.join(N),
            'QUÉ HACER AHORA: pídele que baje los CSV y RIS de cada base y te los SUBA AL CHAT tal ' +
              'cual, para correr corpus.py, Y EN LA MISMA SUBIDA la plantilla oficial del PRISMA ' +
              `(${PLANTILLA_PRISMA}), que prisma_word.py necesita al final: así no hay que pedirla ` +
              'aparte. El _todo.ris es para importarlo en Zotero o Mendeley; el ' +
              '_registro.txt tiene la consulta literal de cada base para la hoja Búsqueda y los Métodos.',
            `El registro queda además como busqueda_${hecho.clave}_registro_${hecho.fecha}.txt en su ` +
              'carpeta y no se pisa si la búsqueda se repite otro día: para recuperar la consulta ' +
              'de una búsqueda anterior, pídelo con "trabajar_en_r" (descargar ese archivo).',
            'PARA EL TEXTO COMPLETO: los CSV traen «open_access.oa_url» y «best_oa_location.pdf_url» ' +
              '(y los RIS la línea L1): de ahí sale qué estudio tiene copia gratis y su enlace directo. ' +
              'Usa esas columnas al armar la lista de PDF por conseguir; no abras cada DOI en la web.',
            `Orden para la identificación, con estos archivos:${N}${orden}`,
            `EN LOS MÉTODOS se declara: búsqueda hecha el ${hecho.fecha} con el conector de Acosta | ` +
              'IA & Research; en Scopus, la lista de documentos de Scopus con sus metadatos de OpenAlex ' +
              'por el DOI; SciELO consultada por OpenAlex. Los registros de Scopus sin DOI no entran ' +
              'al archivo: si son muchos, recomiéndale exportar de Scopus.',
          ]
            .filter(Boolean)
            .join(`${N}${N}`),
        );
      },
    );
  }

  // ── Los indicadores de una revista ───────────────────────────────────────
  //
  // La Fase 1 de la revisión se trababa al elegir revista: Scimago no se deja
  // leer y el tesista no sabía sacar la captura. Esto pregunta a Scopus (la
  // clave de la casa) y a OpenAlex. Ver `scopus.revistas`. El 7-nov-2026 el
  // artículo empírico se trabó igual (cuartiles «por confirmar» y Scimago a
  // mano): va en los dos productos de artículo.
  if (perfil.tipo === 'articulo' && env.scopusApiEnabled) {
    server.registerTool(
      'consultar_revista',
      {
        title: 'Consultar los indicadores de una revista',
        description:
          'Los indicadores de una revista EN SCOPUS, consultados ahora: SJR, SNIP, CiteScore y el ' +
          'CUARTIL DE SCOPUS (por percentil de CiteScore) en cada categoría, con su año; editorial, ' +
          'ISSN y enlace; y de OpenAlex, si está en DOAJ y su APC. Por nombre o por ISSN. ' +
          `ÚSALA al elegir la revista destino ${esRevision(licencia.productCode) ? 'de una revisión' : 'del artículo'}, para cada candidata, EN VEZ de leer ` +
          'Scimago (no se deja leer). Si no aparece, no está en Scopus: búscala en SciELO, Latindex ' +
          'o DOAJ. El cuartil SJR de Scimago se calcula distinto: si su universidad pide ese, dilo y ' +
          'que lo confirme él en scimagojr.com. NUNCA des un cuartil de memoria.',
        inputSchema: ESQUEMA_REVISTA,
      },
      async ({ revista }) => {
        const cupo = await cupoDePrueba('consultar_revista', revista);
        if (cupo.bloqueo) return cupo.bloqueo;
        if (!puedeIrAScopus(licencia.userId)) {
          await licenseService.releaseLimits(cupo.reserva);
          return texto(SCOPUS_SIN_CUPO);
        }
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'consultar_revista', prompt: revista });

        let r;
        try {
          r = await revistasScopus.consultar({ revista });
        } catch (error) {
          await licenseService.releaseLimits(cupo.reserva);
          logger.warn({ err: error, licenseId: licencia.id }, 'Conector: no se consultó la revista');
          return texto(
            (error?.isOperational ? error.message : 'Scopus no contestó bien.') +
              ' Prueba otra vez en un momento. Si sigue igual, deja el cuartil como [POR CONFIRMAR] y ' +
              'SIGUE con la fase: la revista se puede confirmar después, no bloquea.',
          );
        }

        if (r.revistas.length === 0) {
          return texto(
            `Scopus no tiene ninguna revista que se llame «${revista}». O no está en Scopus, o el ` +
              'nombre es otro: prueba con su ISSN. Si es regional, verifica en SciELO, Latindex ' +
              'Catálogo 2.0 o DOAJ; que no esté en Scopus no la hace mala.',
          );
        }

        const fichas = r.revistas.map((v, i) => {
          const lineas = [`${i + 1}. ${v.titulo}${v.editorial ? ` (${v.editorial})` : ''}`];
          lineas.push(`   ISSN ${v.issn ?? '—'}${v.eissn ? ` · e-ISSN ${v.eissn}` : ''}${v.enlace ? ` · ${v.enlace}` : ''}`);
          const metricas = [
            v.sjr && `SJR ${v.sjr.valor} (${v.sjr.anio})`,
            v.snip && `SNIP ${v.snip.valor} (${v.snip.anio})`,
            v.citeScore && `CiteScore ${v.citeScore.valor} (${v.citeScore.anio})`,
          ].filter(Boolean);
          lineas.push(`   ${metricas.length ? metricas.join(' · ') : 'Sin métricas recientes en Scopus: puede estar discontinuada. Dilo.'}`);
          const ultimo = Math.max(Number(v.sjr?.anio) || 0, Number(v.citeScore?.anio) || 0);
          if (ultimo > 0 && ultimo < new Date().getFullYear() - 2) {
            lineas.push(`   OJO: sus últimas métricas son de ${ultimo}. Puede estar DISCONTINUADA en Scopus: no la recomiendes sin confirmarlo.`);
          }
          for (const c of v.categorias.slice(0, 4)) {
            lineas.push(
              `   ${c.cuartil ?? '—'} en ${c.categoria} (percentil ${c.percentil ?? '—'}, puesto ${c.puesto ?? '—'}, CiteScore ${v.citeScore?.anio ?? ''})`,
            );
          }
          const a = v.abierta;
          if (a) {
            lineas.push(
              `   ${a.enDoaj ? 'En DOAJ' : 'No está en DOAJ'} · ${a.accesoAbierto ? 'acceso abierto' : 'no es de acceso abierto'}` +
                ` · APC: ${a.apcUsd != null ? `${a.apcUsd} USD (dato de OpenAlex; confírmalo en su web)` : 'OpenAlex no lo registra; míralo en su web'}` +
                `${a.web ? ` · ${a.web}` : ''}`,
            );
          }
          return lineas.join(N);
        });

        return texto(
          `Revistas en Scopus para «${revista}», consultado el ${r.consultado}:${N}${N}${fichas.join(`${N}${N}`)}${N}${N}` +
            'El cuartil es el de SCOPUS (percentil de CiteScore del último año completo), con su categoría. ' +
            'Escríbelo así en la Ficha: «Q1 en Education, CiteScore 2025, Scopus, consultado el ' +
            `${r.consultado}». Antes de enviar, el autor revisa en la web de la revista que la URL sea la que ` +
            'registra Scopus (hay sitios que suplantan revistas).',
        );
      },
    );
  }

  // ── Qué más leer, a partir de lo que ya tiene ────────────────────────────
  //
  // Las otras dos búsquedas parten de PALABRAS, y las palabras solo encuentran
  // lo que el tesista sabe nombrar. Quien escribe «clima organizacional» no da
  // con lo que su campo publica como «organizational climate», que es lo que su
  // jurado espera ver citado.
  //
  // Esta parte de sus propias fuentes, que ya están dentro de la conversación de
  // su campo. Y el orden de lo que devuelve hacia atrás no es por fama: es por
  // CUÁNTAS DE LAS SUYAS lo citan, que es lo que distingue al clásico de su tema
  // del clásico de otro.
  server.registerTool(
    'ampliar_desde_mis_fuentes',
    {
      title: 'Qué más leer, a partir de lo que ya tiene',
      description:
        'BOLA DE NIEVE sobre la biblioteca del tesista —su Zotero conectado, sus exports y lo ' +
        'que guardó por DOI—: devuelve (a) los trabajos ' +
        'que MÁS DE UNA de sus fuentes citan y él no tiene, y (b) los trabajos recientes que ' +
        'citan a las suyas. ' +
        'ÚSALA en antecedentes y marco teórico, y sobre todo cuando diga que NO SABE QUÉ MÁS ' +
        'BUSCAR o cuando sus búsquedas por palabras ya no den nada nuevo. ' +
        'No lleva tema: parte de su biblioteca, así que no hay nada que teclear. ' +
        'EL NÚMERO QUE IMPORTA es «lo citan N de tus fuentes»: cuanto más alto, más central ' +
        'es ese trabajo EN SU TEMA. Díselo así, no como «muy citado». ' +
        'Es un método declarable —se llama snowballing y tiene guías publicadas—, así que ' +
        'puede escribirlo en su capítulo de metodología. ' +
        'ESTAS FUENTES NO ESTÁN REVISADAS POR ACOSTA y no todas le van a servir: vienen de ' +
        'la conversación de su campo, no de su problema concreto. Preséntalas para que él ' +
        'elija, no como si ya fueran suyas.',
      inputSchema: ESQUEMA_BOLA,
    },
    async ({ desdeAnio, cuantas }) => {
      const cupo = await cupoDePrueba('ampliar_desde_mis_fuentes');
      if (cupo.bloqueo) return cupo.bloqueo;
      await licenseService.recordUsage({
        licenseId: licencia.id,
        tool: 'ampliar_desde_mis_fuentes',
      });

      const { semillas, atras, adelante, caida } = await propiasService.boladeNieve(licencia.userId, {
        desdeAnio,
        cuantas,
      });

      if (caida) {
        await licenseService.releaseLimits(cupo.reserva);
        return texto(
          'El catálogo abierto no está respondiendo ahora mismo. No es nada que hayas hecho ' +
            'tú: es su servidor. Prueba en un rato.',
        );
      }

      if (atras.length === 0 && adelante.length === 0) {
        return texto(
          `Partiendo de tus ${semillas} fuentes no aparece nada nuevo.${N}${N}` +
            'Suele significar una de dos cosas, y las dos son información: o tu biblioteca ya ' +
            'cubre lo que se cita en tu tema —que es una buena noticia y se puede decir en la ' +
            'revisión—, o tus fuentes son de campos distintos y no comparten referencias. ' +
            'Si es lo segundo, sube unas cuantas más del tema exacto de tu tesis y vuelve a ' +
            'intentarlo.',
        );
      }

      const ficha = (f, senal) => {
        const lineas = [`• ${f.authors || '(Autor no consignado)'} (${f.year ?? 's. f.'}). ${f.title}`];
        if (f.source) lineas.push(`   ${f.source}`);
        if (f.doi) lineas.push(`   DOI: ${f.doi}`);
        if (senal) lineas.push(`   [${senal}]`);
        if (f.abstract) lineas.push(`   Resumen: ${resumenCorto(f.abstract, 300)}`);
        return lineas.join('\n');
      };

      const bloques = [];

      if (atras.length > 0) {
        bloques.push(
          'LO QUE CITAN TUS FUENTES Y TÚ NO TIENES\n' +
            atras
              .map((f) =>
                ficha(f, `lo citan ${f.tuyasQueLoCitan} de tus fuentes${f.citas ? ` · ${f.citas} citas en total` : ''}`),
              )
              .join('\n\n'),
        );
      }

      if (adelante.length > 0) {
        bloques.push(
          'LO QUE HA CITADO A TUS FUENTES DESPUÉS\n' +
            adelante.map((f) => ficha(f, f.citas ? `${f.citas} citas` : null)).join('\n\n'),
        );
      }

      return texto(
        `Partiendo de ${semillas} fuentes tuyas:${N}${N}${bloques.join(`${N}${N}`)}${N}${N}` +
          'CÓMO PRESENTARLAS: las de arriba son las que sostienen la conversación de tu tema ' +
          '—cuantas más de tus fuentes las citen, más central—; las de abajo son lo que se ha ' +
          'publicado después, y sirven para que tu marco teórico no se quede viejo. ' +
          'Ninguna está revisada por Acosta y no todas van a servirte: elige tú. ' +
          'PREGÚNTALE CUÁLES QUIERE y guárdaselas con "anadir_a_mis_fuentes" pasando sus DOI; ' +
          'a partir de ahí se citan como cualquier otra fuente suya. ' +
          'Y cita EXACTAMENTE como están escritas, sin cambiar años, autores ni DOIs.',
      );
    },
  );

  // ── Guardar en su biblioteca lo que acaba de encontrar ───────────────────
  //
  // Sin esto, la bola de nieve enseñaba fuentes y las dejaba en el aire: el
  // tesista tenía que copiar los DOI a mano en el panel, y el panel solo ofrece
  // ese campo cuando falla la lectura de un PDF. Una función que termina
  // diciendo «ahora hazlo tú en otro sitio» está a medias.
  //
  // Viaja el DOI y solo el DOI. La ficha la trae el catálogo, así que el año y
  // los autores no pueden salir de la memoria de nadie.
  server.registerTool(
    'anadir_a_mis_fuentes',
    {
      title: 'Guardar fuentes en la biblioteca del tesista',
      description:
        'Guarda en la biblioteca del tesista las fuentes cuyos DOI le pases, para que pueda ' +
        'citarlas en sus capítulos. ' +
        'ÚSALA justo después de "ampliar_desde_mis_fuentes" o de "buscar_en_la_literatura", ' +
        'cuando el tesista diga cuáles quiere: «añade la 1 y la 3», «guárdalas todas». ' +
        'PREGÚNTASELO ANTES: no guardes lo que no te ha pedido. ' +
        'PASA SOLO DOI QUE VENGAN DE UNA BÚSQUEDA, nunca uno recordado ni reconstruido: si ' +
        'no tienes el DOI exacto delante, dilo en vez de inventarlo. ' +
        'Lo repetido no se duplica y lo que el catálogo no conozca se te dirá por su nombre. ' +
        'LIBROS (casi nunca tienen DOI): pásalos en "isbns" con su ISBN; el servidor trae la ' +
        'ficha. Para citar un libro NO hace falta su PDF: no se lo pidas al tesista. ' +
        'TESIS PERUANAS de "buscar_tesis_peruanas": pasa sus id en "repositorio". ' +
        'Una fuente SIN DOI (una tesis de repositorio, un informe, un boletín, una norma) que ' +
        'salió en "buscar_en_la_literatura" o que abriste en esta sesión va en "sinDoi" con los ' +
        'datos copiados de la ficha o de su página y su dirección; las tesis se completan solas ' +
        'con la ficha de ALICIA o LA Referencia. Un material que solo tiene el tesista (el manual ' +
        'o el PPT de su curso) también va en "sinDoi": que lo adjunte en el chat y copias los ' +
        'datos del archivo. Así se cita con clave, no queda [FALTA FUENTE] y NADIE TIENE QUE ' +
        'ESCRIBIR LA FICHA A MANO EN LA WEB.',
      inputSchema: ESQUEMA_ANADIR_REVISION,
    },
    async ({ dois = [], sinDoi = [], isbns = [], repositorio = [] }) => {
      await licenseService.recordUsage({
        licenseId: licencia.id,
        tool: 'anadir_a_mis_fuentes',
      });

      if (dois.length === 0 && sinDoi.length === 0 && isbns.length === 0 && repositorio.length === 0) {
        return texto('No llegó nada que guardar: pasa "dois", "isbns", "repositorio" o "sinDoi".');
      }

      const lineas = [];
      if (repositorio.length > 0) {
        try {
          const rep = await tesisPeruanas.importar(licencia.userId, { ids: repositorio });
          lineas.push(
            `${rep.guardadas} del repositorio guardadas${rep.repetidas > 0 ? ` (${rep.repetidas} ya las tenía)` : ''}` +
              `${rep.noEncontradas > 0 ? `; ${rep.noEncontradas} ya no las devuelve el repositorio: vuelve a buscarlas` : ''}.`,
          );
        } catch (fallo) {
          lineas.push(`No se pudieron guardar las del repositorio: ${fallo.message}`);
        }
        if (dois.length === 0 && sinDoi.length === 0 && isbns.length === 0) {
          return texto(
            `${lineas.join(N)}${N}${N}Ya se pueden citar: búscalas con "buscar_fuentes" o "mis_fuentes" ` +
              'y usa la clave AR que te devuelva. NO escribas la cita a mano.',
          );
        }
      }
      if (isbns.length > 0) {
        const libros = await propiasService.importarPorIsbn({ userId: licencia.userId, isbns });
        if (libros.guardadas > 0) lineas.push(`${libros.guardadas} libros nuevos en su biblioteca.`);
        if (libros.repetidas > 0) lineas.push(`${libros.repetidas} libros ya los tenía: se refrescó la ficha.`);
        if (libros.delCatalogo.length > 0) {
          lineas.push(
            'Estas fichas vienen del catálogo abierto y los nombres pueden estar mal partidos: ' +
              'ENSÉÑASELAS y pregúntale si autor, año y editorial coinciden con su libro. Si alguna ' +
              'no, puede corregirla en «Mis fuentes» de la web.' +
              N +
              libros.delCatalogo
                .map((f) => `· ${f.authors} (${f.year ?? 's. f.'}). ${f.title}. ${f.source ?? '(editorial no consta)'}.`)
                .join(N),
          );
        }
        if (libros.invalidos.length > 0) {
          lineas.push(
            `No son ISBN válidos: ${libros.invalidos.join(', ')}. Pídele que te copie el ISBN de ` +
              'la página de créditos del libro.',
          );
        }
        if (libros.sinRespuesta.length > 0) {
          lineas.push(
            `El catálogo abierto no respondió para ${libros.sinRespuesta.join(', ')}: es un corte suyo, no ` +
              'que el libro no exista. Vuelve a llamar a "anadir_a_mis_fuentes" solo con esos ISBN. Si ' +
              'vuelve a fallar, que lo añada en su Zotero («Añadir elemento por identificador» con el ISBN) ' +
              'y luego llama a "mis_fuentes" con "actualizar": true. NO le pidas el PDF.',
          );
        }
        if (libros.noEncontrados.length > 0 || libros.sinAutor.length > 0) {
          lineas.push(
            `El catálogo abierto no tiene la ficha completa de ${[...libros.noEncontrados, ...libros.sinAutor].join(', ')}. ` +
              'Para esos, que lo añada en su Zotero («Añadir elemento por identificador» con el ISBN) ' +
              'y luego llama a "mis_fuentes" con "actualizar": true. NO le pidas el PDF.',
          );
        }
        if (dois.length === 0 && sinDoi.length === 0) {
          lineas.push(`Ahora tiene ${libros.total} fuentes propias.`);
          return texto(
            `${lineas.join(N)}${N}${N}` +
              'Ya se pueden citar: búscalos con "buscar_fuentes" o "mis_fuentes" y usa la clave AR ' +
              'que te devuelva. NO escribas la cita a mano.',
          );
        }
      }
      if (sinDoi.length > 0) {
        // Sin dirección ni autor no hay de dónde sacar la referencia: es justo
        // la que se escribe de memoria.
        const sinDatos = sinDoi.filter((f) => !f.url && !String(f.autores ?? '').trim());
        const validas = sinDoi.filter((f) => f.url || String(f.autores ?? '').trim());
        if (sinDatos.length > 0) {
          lineas.push(
            `No guardé ${sinDatos.map((f) => `«${f.titulo}»`).join(', ')}: sin dirección hace falta el ` +
              'autor o la institución, copiado del propio archivo. Pídele que lo adjunte en el chat.',
          );
        }
        if (validas.length > 0) {
          const { fichas, completadas } = await completarSinDoi(validas);
          const aMano = await propiasService.importarAMano({ userId: licencia.userId, fuentes: fichas });
          lineas.push(
            `${aMano.guardadas} sin DOI guardadas${aMano.repetidas > 0 ? ` (${aMano.repetidas} ya estaban)` : ''}; ` +
              'búscalas con "buscar_fuentes" para tener su clave.',
          );
          if (completadas.length > 0) {
            lineas.push(
              `Con la ficha oficial del repositorio: ${completadas.map((c) => `«${c.titulo}» (${c.origen})`).join(', ')}.`,
            );
          }
          if (dois.length === 0) {
            lineas.push(`Ahora tiene ${aMano.total} fuentes propias.`);
            return texto(lineas.join(N));
          }
        } else if (dois.length === 0) {
          return texto(lineas.join(N));
        }
      }

      const parte = await propiasService.importarPorDoi({ userId: licencia.userId, dois });

      if (parte.guardadas > 0) lineas.push(`${parte.guardadas} fuentes nuevas en su biblioteca.`);
      if (parte.repetidas > 0) lineas.push(`${parte.repetidas} ya las tenía: se refrescó la ficha.`);
      if (parte.noEncontrados.length > 0) {
        lineas.push(
          `El catálogo abierto no conoce ${parte.noEncontrados.length}: ` +
            `${parte.noEncontrados.join(', ')}. ` +
            'Comprueba que el DOI esté bien copiado; si lo está, esa fuente tendrá que entrar ' +
            'por el export de su base de datos.',
        );
      }

      lineas.push(`Ahora tiene ${parte.total} fuentes propias.`);

      return texto(
        `${lineas.join(N)}${N}${N}` +
          'Ya se pueden citar: búscalas con "buscar_fuentes" cuando redactes, y usa la clave ' +
          'AR que te devuelva. NO escribas la cita a mano.',
      );
    },
  );

  // ── Su biblioteca, sin tema: «entra a mi Zotero» ─────────────────────────
  //
  // El tesista que conectó su Zotero pregunta por él así, y todas las demás
  // búsquedas piden un tema. Sin esto, el asistente buscaba un conector de
  // Zotero, no lo encontraba y le decía que no tenía acceso, con sus quinientas
  // fuentes ya dentro. Va fuera de cualquier condición: su biblioteca no depende
  // de que haya corpus de la casa.
  server.registerTool(
    'mis_fuentes',
    {
      title: 'Su biblioteca, su Zotero y su Mendeley incluidos',
      description:
        'Enseña la biblioteca PROPIA del tesista: la colección de SU ZOTERO y la carpeta de ' +
        'SU MENDELEY que conectó desde su perfil en la web, lo que subió de Scopus, Web of ' +
        'Science o SciELO, y lo que guardó por DOI. Dice cuántas tiene, de dónde vienen y ' +
        'cuándo se actualizaron, y las lista por páginas con la clave de cada una para citarla. ' +
        'Con "actualizar": true trae antes lo nuevo de su Zotero y su Mendeley: úsalo cuando ' +
        'diga que acaba de añadir algo allí, en vez de mandarle a pulsar nada en la web. ' +
        'ÚSALA cuando pregunte por SU ZOTERO, SU MENDELEY, su colección o su carpeta, o por ' +
        '«mis fuentes», «mi biblioteca», «qué tengo». SÍ TIENES ACCESO a lo que trajo de ' +
        'Zotero y de Mendeley: es por aquí, no por otro conector. ' +
        (env.zoteroEnabled
          ? 'Para las de un tema concreto no pases páginas: usa "buscar_fuentes", que busca ' +
            'dentro de estas. '
          : '') +
        'Si tiene muchas, enséñale el resumen y la primera página, y pregúntale qué necesita ' +
        'antes de pedir las demás. ' +
        'SI ADJUNTA UNA MATRIZ de análisis de artículos que le dio su asesor (autor, año, ' +
        'objetivo, metodología, resultados…), llámala con "detalle": true para tener la ficha ' +
        'entera de cada fuente y llénala con eso.',
      inputSchema: ESQUEMA_MIS_FUENTES,
    },
    async ({ pagina, origen, detalle = false, actualizar = false }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'mis_fuentes' });

      // Lo nuevo de su Zotero o su Mendeley, traído aquí mismo: antes se le
      // mandaba a la web a pulsar «Actualizar ahora» y volver (6-dic-2026).
      const alDia = actualizar ? await propiasService.ponerAlDia(licencia.userId) : null;

      const b = await propiasService.biblioteca(licencia.userId, { pagina, origen, detalle });
      const zotero = b.zotero;
      const mendeley = b.mendeley;
      const fecha = (valor) =>
        new Date(valor).toLocaleDateString('es-PE', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        });

      // Lo que explica una lista vacía o corta. Va antes que la lista porque es
      // lo primero que el tesista necesita saber si esperaba ver algo.
      const avisos = [];
      if (alDia) {
        const dicho = { 'al dia': 'se acaba de poner al día', sigue: 'se sigue trayendo', error: 'no se pudo poner al día' };
        const partes = [
          alDia.zotero && `su Zotero ${dicho[alDia.zotero]}`,
          alDia.mendeley && `su Mendeley ${dicho[alDia.mendeley]}`,
        ].filter(Boolean);
        avisos.push(
          partes.length > 0
            ? `Actualizado ahora: ${partes.join('; ')}.` +
                (Object.values(alDia).includes('sigue')
                  ? ' Si aún falta algo, vuelve a pedir la lista en un minuto, sin mandarle a la web.'
                  : '')
            : 'No hacía falta actualizar: no tiene Zotero ni Mendeley con colección elegida, o se trajo hace menos de un minuto.',
        );
      }
      if (zotero?.trayendo && !alDia) {
        avisos.push(
          'Su Zotero se está trayendo AHORA MISMO: puede que falten fuentes. Que vuelva a ' +
            'pedirlo en un par de minutos.',
        );
      }
      if (zotero && !zotero.coleccion) {
        avisos.push(
          'Tiene Zotero conectado pero NO HA ELEGIDO QUÉ TRAER: que entre en su perfil de la ' +
            'web, en «Tu Zotero», y elija una colección o toda su biblioteca. Hasta entonces no ' +
            'se importa nada de ahí.',
        );
      }
      // Ya se trajo y no entró nada. NO es que falte sincronizar: se trae al
      // elegir. Lo normal es que tenga solo PDFs sueltos, sin autor ni año, y
      // eso no se cita. El 24-oct-2026 el asistente le dijo a una tesista que
      // esperara a la noche y no iba a llegar nada.
      if (
        zotero?.coleccion &&
        zotero.ultima &&
        !zotero.trayendo &&
        !zotero.error &&
        b.deZotero === 0
      ) {
        avisos.push(
          `Su Zotero YA SE TRAJO (de «${zotero.coleccion}», el ${fecha(zotero.ultima)}) y no ` +
            'entró ninguna fuente. NO le digas que espere a la noche ni que falta sincronizar: ' +
            'esperar no lo arregla. Casi siempre es porque en Zotero tiene solo PDFs sueltos, ' +
            'sin autor ni fecha, y un PDF sin ficha no se puede citar. Dile que abra el Zotero de ' +
            'ESCRITORIO (la web de Zotero no tiene esta opción), seleccione los PDFs, clic ' +
            'derecho → «Recuperar metadatos del PDF» y sincronice; luego tú llamas a "mis_fuentes" ' +
            'con "actualizar": true. Los LIBROS puedes guardarlos tú con "anadir_a_mis_fuentes" y ' +
            'su ISBN, y lo demás sin DOI con "sinDoi" (que te adjunte el archivo en el chat).',
        );
      }
      if (zotero?.error) {
        avisos.push(
          `La última vez que se intentó traer su Zotero falló: «${zotero.error}». Díselo; ` +
            'desde «Tu Zotero» en su perfil puede volver a conectarlo o pulsar «Actualizar ahora».',
        );
      }
      if (mendeley?.trayendo) {
        avisos.push(
          'Su Mendeley se está trayendo AHORA MISMO: puede que falten fuentes. Que vuelva a ' +
            'pedirlo en un par de minutos.',
        );
      }
      if (mendeley && !mendeley.coleccion) {
        avisos.push(
          'Tiene Mendeley conectado pero NO HA ELEGIDO QUÉ TRAER: que entre en su perfil de la ' +
            'web, en «Tu Mendeley», y elija una carpeta o toda su biblioteca. Hasta entonces no ' +
            'se importa nada de ahí.',
        );
      }
      if (mendeley?.error) {
        avisos.push(
          `La última vez que se intentó traer su Mendeley falló: «${mendeley.error}». Díselo; ` +
            'desde «Tu Mendeley» en su perfil puede volver a conectarlo o pulsar «Actualizar ahora».',
        );
      }

      if (b.total === 0) {
        return texto(
          'El tesista todavía no tiene fuentes propias.' +
            N +
            N +
            (avisos.length > 0
              ? avisos.join(N)
              : 'Díselo tal cual y cuéntale cómo traerlas desde su perfil en la web: conectando ' +
                'su Zotero o su Mendeley en «Tus herramientas» —elige una colección o carpeta y ' +
                'se trae en ese momento y luego se pone al día sola cada noche— o ' +
                'subiendo su export de Scopus, Web of Science o SciELO en «Mis fuentes».') +
            (env.zoteroEnabled
              ? `${N}${N}Mientras tanto, "buscar_fuentes" sigue buscando en la biblioteca de Acosta.`
              : ''),
        );
      }

      const resumen = [`Biblioteca propia del tesista: ${b.total} fuentes.`];
      if (b.deZotero > 0) {
        const deDonde = zotero?.coleccion ? ` —de «${zotero.coleccion}»` : '';
        const alDia = zotero?.ultima ? `, al día del ${fecha(zotero.ultima)}` : '';
        const cierre = deDonde ? '—' : '';
        resumen.push(
          `· ${b.deZotero} de su Zotero${deDonde}${alDia}${cierre}.` +
            (zotero ? '' : ' Ya no tiene Zotero conectado: se quedaron las que había traído.'),
        );
      }
      if (b.deMendeley > 0) {
        const deDonde = mendeley?.coleccion ? ` —de «${mendeley.coleccion}»` : '';
        const alDia = mendeley?.ultima ? `, al día del ${fecha(mendeley.ultima)}` : '';
        const cierre = deDonde ? '—' : '';
        resumen.push(
          `· ${b.deMendeley} de su Mendeley${deDonde}${alDia}${cierre}.` +
            (mendeley ? '' : ' Ya no tiene Mendeley conectado: se quedaron las que había traído.'),
        );
      }
      if (b.subidas > 0) {
        resumen.push(
          `· ${b.subidas} que subió él: de un export de Scopus, Web of Science o SciELO, o por DOI.`,
        );
      }

      const filtro =
        b.origen === 'zotero'
          ? ' (solo las de Zotero)'
          : b.origen === 'mendeley'
            ? ' (solo las de Mendeley)'
            : b.origen === 'subidas'
            ? ' (solo las subidas)'
            : '';

      if (b.fuentes.length === 0) {
        return texto(
          `${resumen.join(N)}${avisos.length > 0 ? N + N + avisos.join(N) : ''}${N}${N}` +
            (b.enElFiltro === 0
              ? `No hay ninguna${filtro}. Pide la lista sin "origen" para verlas todas.`
              : `La página ${b.pagina} no existe${filtro}: hay ${b.paginas}.`),
        );
      }

      // La marca de origen solo si hay de más de una procedencia: en una
      // biblioteca que es toda de Zotero, repetir «Zotero» cuarenta veces no
      // dice nada.
      const mezcladas =
        b.origen === 'todas' && [b.deZotero, b.deMendeley, b.subidas].filter((n) => n > 0).length > 1;
      const MARCAS = { ZOTERO: '   · Zotero', MENDELEY: '   · Mendeley' };
      const recortar = (valor, largo) => {
        const limpio = String(valor ?? '').trim();
        return limpio.length > largo ? `${limpio.slice(0, largo - 1)}…` : limpio;
      };

      const lista = b.fuentes.map((f, i) => {
        // Con detalle, los autores enteros (500 es lo que se guarda): la matriz
        // del asesor los pide todos y cortados obligan a buscarlos en el PDF.
        const autores = recortar(f.authors, detalle ? 500 : 90) || '(Autor no consignado)';
        const marca = mezcladas ? (MARCAS[f.origin] ?? '   · subida') : '';
        const titulo = recortar(f.title, 180);
        const linea = `${b.desde + i}. [${f.ref}]  ${autores} (${f.year ?? 's. f.'}). ${titulo}${marca}`;
        if (!detalle) return linea;
        // La ficha entera, para la matriz del asesor. Lo que no hay se dice:
        // si no, el asistente rellena el hueco con lo que recuerda.
        const extra = [
          `   Revista o fuente: ${recortar(f.source, 200) || '(no consta)'}`,
          `   DOI: ${f.doi || '(no consta)'}`,
          `   Resumen: ${recortar(f.abstract, 1500) || '(NO HAY RESUMEN: para esta, hace falta el PDF)'}`,
        ];
        if (f.notes) extra.push(`   Notas: ${recortar(f.notes, 600)}`);
        return [linea, ...extra].join(N);
      });

      const siguiente =
        b.pagina < b.paginas
          ? `${N}${N}Hay más: para seguir, pide "pagina": ${b.pagina + 1}${detalle ? ' con "detalle": true' : ''}.`
          : '';

      // Cómo se llena la matriz del asesor. Va solo con la ficha entera: es la
      // única vez que el asistente tiene los resúmenes delante para hacerlo.
      const matriz = detalle
        ? 'SI ES PARA LA MATRIZ DE SU ASESOR (el Excel o Word que adjuntó en el chat): usa SUS ' +
          'columnas, en su orden y con sus nombres, sin añadir ni quitar ninguna, y una fila por ' +
          'fuente. Autor, año, título, revista y DOI salen de estas fichas. Objetivo, metodología, ' +
          'muestra, resultados o conclusiones solo de lo que diga el resumen o el PDF que haya ' +
          'adjuntado: NUNCA de lo que recuerdes del artículo. Si para una celda no está el dato, ' +
          'escribe «Falta el PDF» y, al terminar, dile en una frase de cuáles le hace falta ' +
          'adjuntar el PDF para completarla. Devuélvele la matriz llena en el mismo formato que ' +
          'la subió (Excel o Word), lista para descargar.' +
          N +
          N
        : '';

      return texto(
        `${resumen.join(N)}${avisos.length > 0 ? N + N + avisos.join(N) : ''}${N}${N}` +
          `Página ${b.pagina} de ${b.paginas}${filtro}, por autor:${N}${N}` +
          `${lista.join(N)}${siguiente}${N}${N}` +
          matriz +
          'ESTAS LAS ELIGIÓ EL TESISTA y NO están revisadas por Acosta: no se las presentes como ' +
          'si lo estuvieran. ' +
          'CÓMO SE CITAN: con la clave entre corchetes en el texto que guardes —«…afecta al ' +
          'rendimiento [AR97D22F86].», o «[AR97D22F86:n] sostienen que…» si el autor va en la ' +
          'frase—. Al armar el Word, el servidor escribe la cita y la referencia en la norma del ' +
          'proyecto. NO escribas tú la cita ni la bibliografía, y no cambies títulos ni años. ' +
          (env.zoteroEnabled
            ? 'Para las que traten de un tema concreto, "buscar_fuentes" busca dentro de estas ' +
              'y te da el resumen de cada una. '
            : '') +
          'Si falta una que tiene en Zotero o en Mendeley, vuelve a llamar a "mis_fuentes" con ' +
          '"actualizar": true: la trae en ese momento, sin mandarle a la web. Si aun así no ' +
          'aparece, es que no está en la colección o carpeta que eligió. Si es un LIBRO, también ' +
          'puedes guardarlo tú con "anadir_a_mis_fuentes" y su ISBN. NUNCA le pidas el PDF para citarlo.',
      );
    },
  );

  // ── R, en la conversación ────────────────────────────────────────────────
  //
  // El tesista ya no abre ninguna página ni escribe código: Claude le pregunta
  // lo que necesita y corre el análisis aquí. R va dentro de la jaula de
  // infra/r/, nunca en este proceso, y cada ejecución se guarda en el análisis
  // del proyecto, donde la leen ver_analisis y el repaso de cifras.
  server.registerTool(
    'trabajar_en_r',
    {
      title: 'Correr el análisis en R',
      description:
        'Una sesión de R de verdad para el análisis del tesista, que manejas TÚ: él no escribe ' +
        'código ni instala nada. Es la sesión de su proyecto y conserva los objetos entre llamadas.\n\n' +
        'CÓMO SE USA\n' +
        '· Sin argumentos: qué hay en la sesión —las columnas de sus datos, los objetos, los ' +
        'archivos—. Si todavía no subió sus datos, devuelve un enlace para que los suba desde su ' +
        'navegador: dáselo como enlace que se pulsa, sin escribir la dirección.\n' +
        '· codigo: ejecuta R y devuelve la consola, los gráficos como imagen y cómo se lee cada ' +
        'prueba. Ya existen `datos` (su matriz) y estas funciones: alfa_de_cronbach(items), ' +
        'puntaje(datos, columnas), normalidad(x), descriptivos(datos), frecuencias(x) y ' +
        'escribir_csv(tabla, "archivo.csv"). Si lo que subió es un exporte bibliográfico, ver ' +
        'MAPEO BIBLIOMÉTRICO.\n' +
        '· descargar: un enlace para que baje un archivo que creó el análisis.\n' +
        '· subir: un enlace para subir otro archivo cuando ya hay datos (su matriz corregida o un ' +
        'exporte bibliográfico); reemplaza lo que hay en la sesión.\n' +
        '· SI SUS DATOS ESTÁN EN MUCHOS PDF (un informe por caso: laboratorio, equipo, análisis de ' +
        'suelo o agua), el mismo enlace acepta la carpeta entera o los PDF a la vez y el servidor arma ' +
        'la matriz con código: una fila por caso, juntando los informes de un mismo caso por el nombre ' +
        'del archivo o por su carpeta, y sin los datos personales. NUNCA le pidas que la pase a mano ni ' +
        'que te pegue los PDF para transcribirlos tú. Al volver, la sesión dice cómo se armó y qué revisar.\n' +
        '· spss: ejecuta sintaxis de SPSS de verdad, en PSPP (ver SPSS).\n' +
        '· reiniciar: borra los objetos y vuelve a leer sus datos.\n' +
        '· informe: arma el informe en Word del análisis y da el enlace (ver INFORME EN WORD).\n\n' +
        'ANTES DE CORRER PRUEBAS, PREGÚNTALE lo que no sepas —sus variables y dimensiones, qué ' +
        'ítems forman cada una, si su hipótesis es de relación o de diferencia—, y mira antes ' +
        '"mi_proyecto" o "ver_capitulo": la metodología puede estar ya acordada. Ve por pasos ' +
        '(confiabilidad, puntajes, normalidad y la prueba que toque) y explícale cada resultado ' +
        'en una o dos frases, sin jerga.\n\n' +
        'SUS DATOS SON PERSONALES: no imprimas la matriz ni filas enteras. Si necesitas ver ' +
        'valores para encontrar un error, head() de pocas filas y solo de las columnas necesarias.\n\n' +
        'MAPEO BIBLIOMÉTRICO: si pide un mapeo o análisis bibliométrico y "listar_capitulos" trae ' +
        'la herramienta o la fase de mapeo bibliométrico, ÁBRELA PRIMERO con "redactar" y sigue sus ' +
        'pasos: es el método, y sabe dónde va cada cosa en su documento.\n\n' +
        CIERRE_DE_LA_DESCRIPCION,
      guia:
        'Una sesión de R de verdad para el análisis del tesista, que manejas TÚ: él no escribe ' +
        'código ni instala nada. Es la sesión de su proyecto y conserva los objetos entre llamadas.\n\n' +
        'CÓMO SE USA\n' +
        '· Sin argumentos: qué hay en la sesión —las columnas de sus datos, los objetos, los ' +
        'archivos—. Si todavía no subió sus datos, devuelve un enlace para que los suba desde su ' +
        'navegador: dáselo como enlace que se pulsa, sin escribir la dirección.\n' +
        '· codigo: ejecuta R y devuelve la consola, los gráficos como imagen y cómo se lee cada ' +
        'prueba. Ya existen `datos` (su matriz) y estas funciones: alfa_de_cronbach(items), ' +
        'puntaje(datos, columnas), normalidad(x), descriptivos(datos), frecuencias(x) y ' +
        'escribir_csv(tabla, "archivo.csv"). Si lo que subió es un exporte bibliográfico, ver ' +
        'MAPEO BIBLIOMÉTRICO.\n' +
        '· descargar: un enlace para que baje un archivo que creó el análisis.\n' +
        '· subir: un enlace para subir otro archivo cuando ya hay datos (su matriz corregida o un ' +
        'exporte bibliográfico); reemplaza lo que hay en la sesión.\n' +
        '· SI SUS DATOS ESTÁN EN MUCHOS PDF (un informe por caso: laboratorio, equipo, análisis de ' +
        'suelo o agua), el mismo enlace acepta la carpeta entera o los PDF a la vez y el servidor arma ' +
        'la matriz con código: una fila por caso, juntando los informes de un mismo caso por el nombre ' +
        'del archivo o por su carpeta, y sin los datos personales. NUNCA le pidas que la pase a mano ni ' +
        'que te pegue los PDF para transcribirlos tú. Al volver, la sesión dice cómo se armó y qué revisar.\n' +
        '· spss: ejecuta sintaxis de SPSS de verdad, en PSPP (ver SPSS).\n' +
        '· reiniciar: borra los objetos y vuelve a leer sus datos.\n' +
        '· informe: arma el informe en Word del análisis y da el enlace (ver INFORME EN WORD).\n\n' +
        'SPSS: si el tesista quiere su análisis «en SPSS», o su asesor lo exige, usa spss en vez de ' +
        'codigo. Lo ejecuta PSPP, el programa libre de GNU que corre la misma sintaxis que IBM SPSS y ' +
        'lee y escribe .sav. Los datos de la sesión ya están abiertos, incluido lo que hayas creado en ' +
        'R (puntajes, recodificaciones), así que no pongas GET FILE. Escribe como en SPSS: FREQUENCIES, ' +
        'DESCRIPTIVES, EXAMINE (normalidad con /PLOT NPPLOT), RELIABILITY (alfa de Cronbach), ' +
        'CORRELATIONS, NONPAR CORR (Spearman), T-TEST, ONEWAY, NPAR TESTS (Mann-Whitney, Wilcoxon, ' +
        'Kruskal-Wallis, chi-cuadrado), CROSSTABS, REGRESSION, LOGISTIC REGRESSION, FACTOR, COMPUTE, ' +
        'RECODE y VALUE LABELS. Lo que PSPP no tiene (ecuaciones estructurales, PLS-SEM, AMOS, modelos ' +
        'mixtos) hazlo con codigo en R. Las tablas salen en inglés, como en un SPSS en inglés: ' +
        'explícaselas en su idioma. Al tesista le quedan para bajar el .sav con sus etiquetas, la ' +
        'sintaxis entera y las tablas en un archivo que abre Word; la respuesta dice sus nombres. En ' +
        'su tesis se escribe «procesado con PSPP, compatible con IBM SPSS»; NUNCA que se usó IBM SPSS.\n\n' +
        'ANTES DE CORRER PRUEBAS, PREGÚNTALE lo que no sepas —sus variables y dimensiones, qué ' +
        'ítems forman cada una, si su hipótesis es de relación o de diferencia—, y mira antes ' +
        '"mi_proyecto" o "ver_capitulo": la metodología puede estar ya acordada. Ve por pasos ' +
        '(confiabilidad, puntajes, normalidad y la prueba que toque) y explícale cada resultado ' +
        'en una o dos frases, sin jerga.\n\n' +
        'SUS DATOS SON PERSONALES: no imprimas la matriz ni filas enteras. Si necesitas ver ' +
        'valores para encontrar un error, head() de pocas filas y solo de las columnas necesarias.\n\n' +
        'PAQUETES, además de R base (factanal, prcomp, glm…) y los recomendados (MASS, nlme, ' +
        'survival…). Sirven a cualquier carrera:\n' +
        '· Datos y gráficos: tidyverse, rio, skimr, Hmisc, mice, ggplot2, ggpubr, patchwork, ' +
        'GGally, ggthemes, viridis, ggalluvial, corrplot, sjPlot, ggeffects.\n' +
        '· Tablas para el tesista: flextable y officer (Word), kableExtra, writexl, openxlsx; ' +
        'leer: readxl, haven.\n' +
        '· Psicometría: psych, GPArotation, psy, lavaan, semTools, semPlot (diagramas de ruta), ' +
        'eRm, polycor, qgraph, MVN (normalidad multivariante), nFactors y paran (factores a ' +
        'retener), mirt y ltm (teoría de respuesta al ítem), difR (DIF), irr (acuerdo entre jueces).\n' +
        '· PLS-SEM: seminr, cSEM, plspm. El bootstrap, con cores = 1 y unos 1000 remuestreos: la ' +
        'sesión no deja paralelizar y 5000 no caben en el tiempo.\n' +
        '· Inferencia: car, rstatix, nortest, coin, multcomp, effectsize, performance, broom, ' +
        'emmeans, pwr (tamaño de muestra), vcd, ordinal, pscl, lme4, lmerTest, moments, DescTools, ' +
        'BayesFactor (factores de Bayes).\n' +
        '· Salud: epitools, epiR, pROC, survival, survminer, metafor y meta (metaanálisis).\n' +
        '· Encuestas con muestreo complejo: survey.\n' +
        '· Economía y finanzas: plm, fixest, panelr, pdynmc (panel dinámico GMM), AER, lmtest, ' +
        'sandwich, forecast, tseries, urca, zoo, xts.\n' +
        '· Diseño experimental y agronomía: agricolae (DCA, DBCA, parcelas divididas; HSD, LSD, Duncan) y rsm (superficie de respuesta: Box-Behnken con bbd(), compuesto central con ccd(), modelo cuadrático con rsm(), punto estacionario y análisis canónico).\n' +
        '· Biología y ambiente: vegan, ade4.\n' +
        '· Datos espaciales: sf y terra, con coordenadas o archivos que suba el tesista; sin mapas ' +
        'base de fondo, que se descargan de internet.\n' +
        '· Multivariante y machine learning: FactoMineR, factoextra, dendextend, caret, ' +
        'randomForest, glmnet, e1071.\n' +
        '· Texto (respuestas abiertas, entrevistas): tidytext, tm, SnowballC, wordcloud, quanteda ' +
        '(con quanteda.textstats y quanteda.textplots), topicmodels.\n' +
        '· Tablas listas: gtsummary («Tabla 1» y regresiones; al Word con as_flex_table), ' +
        'apaTables, janitor.\n' +
        '· Bibliometría: bibliometrix (e igraph para sus redes). Ver MAPEO BIBLIOMÉTRICO.\n' +
        'Los library() se recuerdan entre llamadas. Carga solo lo que uses: cada paquete suma ' +
        'segundos a cada llamada. NO hay brms, rstanarm ni blavaan (Stan compila cada modelo y aquí ' +
        'no hay compilador; para lo bayesiano, BayesFactor), ni leaflet, tmap o FielDHub (mapas y ' +
        'aplicaciones interactivas que no se ven en el chat ni en un Word).\n\n' +
        'MAPEO BIBLIOMÉTRICO: si pide un mapeo o análisis bibliométrico y "listar_capitulos" trae ' +
        'la herramienta o la fase de mapeo bibliométrico, ÁBRELA PRIMERO con "redactar" y sigue sus ' +
        'pasos: es el método, y sabe dónde va cada cosa en su documento. EL CAMINO NORMAL ES SU ' +
        'PERFIL, no un enlace: en acostaresearch.com/perfil, pestaña «Tus fuentes de Scopus», busca ' +
        'con la ecuación («Consulta avanzada») y pulsa «Hacer un mapeo bibliométrico con estos ' +
        'resultados»; los datos llegan solos a esta sesión. Dale esas indicaciones. En el ARTÍCULO de ' +
        'revisión (Fase 3B) es al revés: lo preferente es el exporte oficial de su universidad, y el ' +
        'perfil queda para quien no tiene ese acceso; la fase lo explica. Del perfil, Scopus elige los ' +
        'documentos y sus datos son de OpenAlex: se escribe «búsqueda en Scopus; metadatos de ' +
        'OpenAlex», nunca «datos de Scopus». Con un archivo ' +
        'exportado, al mismo enlace de subida puede subir, en vez de una matriz, el exporte ' +
        'de Scopus (CSV, BibTeX o el texto plano que baja por defecto), de Web of Science (texto plano ' +
        'o BibTeX) o de PubMed. Entonces `datos` ya es la tabla de bibliometrix, una fila por ' +
        'documento, con sus etiquetas (AU, TI, SO, PY, TC, CR, DE, ID, C1…). Antes de que exporte, ' +
        'dile que marque TODOS los campos, o al menos resumen, palabras clave, afiliaciones y ' +
        'referencias: sin referencias no hay cocitación ni acoplamiento. Lo que llega desde el perfil ' +
        'trae los datos de OpenAlex, sus palabras clave y sus identificadores en las referencias, y ' +
        'eso se declara en Métodos.\n' +
        'Funciones de la casa para esto: resumen_bibliometrico(k = 10) —información principal, ' +
        'producción anual, autores, fuentes, países y lo más citado— y figura_bibliometrica(tipo), que ' +
        'guarda «figura_<tipo>.png» lista para el informe, la dibuja aquí e imprime sus cifras. Tipos: ' +
        'produccion_anual, fuentes, autores, paises, palabras, coocurrencia, mapa_tematico, cocitacion, ' +
        'coautoria, colaboracion_paises, bradford y lotka; opciones n (cuántos), campo ("DE" palabras ' +
        'de autor, "ID" las de la base, "TI" o "AB" los términos de títulos o resúmenes, que es lo que ' +
        'toca si los datos son de OpenAlex) y minfreq (mapa temático). Si los datos no los subió él, ' +
        'al mirar la sesión sale DE DÓNDE SALIERON: úsalo en el PRISMA y los Métodos. UNA figura por llamada: con miles ' +
        'de documentos, cada red se come buena parte del tiempo. Para lo demás, las funciones de ' +
        'bibliometrix tal cual (thematicEvolution, conceptualStructure, histNetwork…). NO hay ' +
        'biblioshiny: aquí no hay navegador ni red. Las figuras de bibliometrix rotulan en inglés ' +
        '(«Motor Themes»): nómbralas en español en el texto.\n' +
        'Su licencia EXIGE citarlo en lo que se publique: antes del informe, guarda la fuente con ' +
        '"anadir_a_mis_fuentes" (DOI 10.1016/j.joi.2017.08.007; Aria y Cuccurullo, 2017, Journal of ' +
        'Informetrics) y cítala con su clave en el párrafo de método.\n\n' +
        'INFORME EN WORD: cuando pida su informe o su capítulo de resultados en Word, manda solo ' +
        '«informe». El servidor pone las tablas en APA, mete las figuras de la sesión, pone las citas y ' +
        'las referencias en la norma que elija y te da el enlace.\n' +
        'El texto va en Markdown, como un capítulo: «# 4.1. Resultados descriptivos», «## 4.1.1. …» y ' +
        'párrafos separados por una línea en blanco.\n' +
        'Una TABLA es un bloque sin líneas en blanco: «**Tabla 1**», «*Título*», la tabla con «|» y su ' +
        'fila «|---|», y «*Nota.* …».\n' +
        'Una FIGURA, igual: «**Figura 1**», «*Título*», «![](figura1.png)» y «*Nota.* Procesado en R ' +
        '4.3.3.». El PNG tiene que estar en la sesión: guárdalo antes con png("figura1.png", width = ' +
        '1600, height = 1100, res = 200); …; dev.off().\n' +
        'ESTRUCTURA DE REFERENCIA —es un ejemplo: adáptala a su diseño y a sus objetivos, y no pongas ' +
        'apartados que no apliquen—: un párrafo de apertura (qué se analizó, con cuántos participantes ' +
        'y qué instrumento); resultados descriptivos, con una tabla por variable u objetivo ' +
        '(niveles, frecuencia, porcentaje), su figura si aporta y un párrafo que la interprete; ' +
        'resultados inferenciales, con los supuestos (normalidad) y la decisión que justifican, y una ' +
        'sección por hipótesis con la tabla de la prueba (estadístico, p, decisión, magnitud o tamaño ' +
        'del efecto), su figura si aporta y la interpretación contra la hipótesis; y los resultados ' +
        'complementarios, si los hubo. Tablas y figuras numeradas en orden, cada una con título y nota, ' +
        'y nombradas en el texto («la Tabla 3 muestra…»). Un estudio cualitativo, experimental o ' +
        'comparativo lleva sus propios apartados.\n' +
        'CADA CIFRA SALE DE LA CONSOLA DE ESTA SESIÓN: la respuesta te marca las que no encuentre.\n\n' +
        'LÍMITES: sin internet, sin install.packages y sin salir de su carpeta. Cada llamada ' +
        `tiene ${env.R_LIMITE_SEGUNDOS} segundos y 400 MB (900 MB si sus datos son un exporte ` +
        'bibliográfico).\n\n' +
        'Todo lo que ejecutas queda guardado en su análisis: "ver_analisis" lo lee, y las cifras ' +
        'que vayan al texto se guardan con "guardar_analisis" (resultados), como siempre.',
      inputSchema: ESQUEMA_TRABAJAR_EN_R,
    },
    async ({ codigo, spss, reiniciar, descargar, subir, informe }) => {
      // El informe va aparte: no ejecuta R, arma un Word con lo que ya salió.
      if (informe) {
        const cupo = await cupoDePrueba('trabajar_en_r');
        if (cupo.bloqueo) return cupo.bloqueo;
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'trabajar_en_r:informe' });
        try {
          return await rService.informe({
            userId: licencia.user.id,
            productCode: licencia.productCode,
            titulo: informe.titulo,
            texto: informe.texto,
            norma: informe.norma,
            darEnlace,
          });
        } catch (error) {
          logger.error({ err: error, licenseId: licencia.id }, 'Falló el informe de R');
          return texto(
            'No se pudo armar el informe por un fallo del servidor. No es nada del texto: vuelve a ' +
              'intentarlo en un momento y, si se repite, díselo al tesista.',
          );
        }
      }

      // Solo ejecutar gasta cupo en un conector de prueba: mirar la sesión no.
      if ((typeof codigo === 'string' && codigo.trim() !== '') || (typeof spss === 'string' && spss.trim() !== '')) {
        const cupo = await cupoDePrueba('trabajar_en_r');
        if (cupo.bloqueo) return cupo.bloqueo;
      }
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'trabajar_en_r' });

      try {
        const { contenido, bloqueo } = await rService.trabajar({
          userId: licencia.user.id,
          productCode: licencia.productCode,
          codigo,
          spss,
          reiniciar,
          descargar,
          subir,
          darEnlace,
        });

        // El intento queda en el uso de la licencia, donde lo ve la vigilancia.
        if (bloqueo) {
          await licenseService.recordUsage({
            licenseId: licencia.id,
            tool: `trabajar_en_r:${bloqueo.regla}`.slice(0, 60),
            ok: false,
          });
        }
        return contenido;
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'Falló trabajar_en_r');
        return texto(
          'No se pudo ejecutar el análisis por un fallo del servidor. No es nada del código: ' +
            'vuelve a intentarlo en un momento y, si se repite, díselo al tesista.',
        );
      }
    },
  );

  /**
   * Lo que recibe Claude para humanizar lo que pide "ver_mi_documento" con "solo_marcados".
   *
   * Sustituye a la skill entera (mil cuatrocientas líneas) y a las fichas por
   * párrafo: lo que se puede contar lo cuenta `humanizar_mi_documento`, y aquí
   * queda solo lo que hay que saber para reescribir. Sale en la primera tanda.
   */
  function respuestaMarcados(leido) {
    return respuestaLoMarcado({ ...leido, modo: 'documento', tipo: leido.tipoReporte });
  }

  /**
   * Lo que "redactar" pone delante del humanizador: con qué documento se trabaja.
   *
   * La pregunta ya estaba en "ver_mi_documento", pero ahí llega tarde: el
   * asistente abría la skill y mandaba al tesista a su perfil a buscar dónde
   * subir. Aquí se dice qué hay en el servidor y se pregunta lo primero, para
   * que todo se haga desde la conversación.
   */
  async function bloqueDeDocumento() {
    const userId = licencia.user.id;
    const { productCode } = licencia;
    const ficha = await documentoService.fichaDe(userId, productCode);
    const enElMetodo = await projectService.enlaceDelWord(userId, productCode);

    const opciones = [
      ficha
        ? `el documento que ya subió: «${ficha.nombre}», del ${fechaCorta(ficha.subidoAt)}` +
          (ficha.humanizados > 0 ? ` (${ficha.humanizados} párrafos ya humanizados)` : '')
        : null,
      enElMetodo ? 'lo que escribisteis juntos y está guardado en el método' : null,
      'subir un documento nuevo',
    ].filter(Boolean);

    return (
      'ANTES DE HUMANIZAR, PREGÚNTALE CON QUÉ DOCUMENTO TRABAJAS, si en esta conversación todavía no ' +
      `se lo preguntaste. ${
        opciones.length > 1
          ? `Dale a elegir entre: ${opciones.join('; o ')}.`
          : 'En el servidor todavía no hay ninguno: dile que lo sube ahora mismo, sin salir de aquí.'
      } ` +
      'Para subirlo, llama a "subir_mi_documento" y dale el enlace: se sube desde esta conversación, ' +
      'NO lo mandes a su perfil de acostaresearch.com ni le pidas que lo adjunte en el chat. ' +
      'No empieces a humanizar hasta que conteste.'
    );
  }

  /**
   * Lo que "redactar" pone delante de la skill: si la fase ya trae texto del
   * avance, las reglas para no escribir con moldes y la voz del tesista.
   */
  async function bloqueDeRedaccion(capitulo) {
    const { avance, voz } = await redaccion.contextoDeRedaccion(licencia.user.id, licencia.productCode, capitulo);
    const partes = [];
    if (avance) {
      partes.push(
        `ESTA FASE YA TIENE TEXTO: ${avance.palabras} palabras que vinieron de su avance («${avance.nombre}»). ` +
          'Antes de redactar nada, léelo con "ver_capitulo" ("texto": true) y pregúntale si lo continúas, lo ' +
          'revisas o lo humanizas. No empieces de cero ni lo reemplaces sin que lo diga.',
      );
    }
    partes.push(REGLAS_DE_REDACCION);
    if (voz) {
      partes.push(
        `VOZ DEL TESISTA (${voz.origen === 'reporte-ia' ? 'párrafos suyos que Turnitin dio 0 % IA' : 'párrafos de su avance'}; ` +
          `escribe como él):${N}${voz.parrafos.map((v) => `> ${v}`).join(N)}`,
      );
    }
    return partes.join(N + N);
  }

  /** Lo marcado por un reporte, con sus reglas y la voz, para el Word subido o los capítulos. */
  function avisoDePruebaIa(prueba) {
    if (!prueba?.fase) return '';
    const excepcion = 'EXCEPCIÓN A «REESCRÍBELOS TODOS» DE LAS REGLAS DEL REPORTE DE IA: ';
    if (prueba.fase === 'prueba') return excepcion + 'de los ya humanizados trabaja SOLO la prueba consecutiva ' +
      `${prueba.ids.map((id) => `¶${id}`).join(', ')}. Los nunca humanizados se trabajan como siempre. ` +
      'Tras guardar la prueba, entrega el Word con "enlace_del_word", pide medirlo completo y subir el reporte nuevo; no sigas con los demás rehechos.';
    if (prueba.fase === 'medir' || prueba.fase === 'sinMedida') return excepcion +
      'la prueba ya se reservó o guardó. No entregues más rehechos ni propongas otra pasada. Da el Word con "enlace_del_word", ' +
      'pide medirlo y subir el reporte nuevo. Evalúa los guardados y ubicados si alcanzan al menos la mitad de la prueba; ' +
      'si no, se prepara otra prueba con ese reporte, sin pedir reportes indefinidamente.';
    if (prueba.fase === 'material') return excepcion +
      `solo ${prueba.limpios} de ${prueba.total} párrafos de la prueba salieron limpios, menos de la mitad. ` +
      'No propongas otra pasada. Pide material propio del tesista (un caso, ejemplo o fuente real), sin inventar; con él, propón los párrafos y ' +
      CON_MATERIAL + ' ' +
      'Si tras saberlo insiste en seguir sin ese material, llama a "ver_lo_marcado" con "reporte": "ia", "insistir": true. ' +
      'Los nunca humanizados se trabajan como siempre.';
    if (prueba.fase === 'liberada') return prueba.pocos
      ? 'Quedan menos de 20 párrafos repetidos en este reporte; se trabajan normalmente.'
      : `PRUEBA: ${prueba.limpios} de ${prueba.total} guardados y ubicados salieron limpios, al menos la mitad; se libera el resto para este reporte.`;
    return 'El tesista insistió en continuar tras conocer la advertencia; trabaja lo marcado sin inventar material ni prometer porcentajes.';
  }

  const CON_MATERIAL =
    'guarda con "humanizar_mi_documento" SOLO los párrafos que él apruebe en el chat, cada uno con su "material" (de dónde ' +
    'sale cada dato). Lo de una fuente se cita después con "citar_mi_documento".';

  function respuestaLoMarcado(leido) {
    if (leido.avisoGenerico) return 'AVISO DE TEXTO GENÉRICO: el documento casi no trae citas, cifras ni casos; ' +
      'reescribirlo así casi nunca baja la IA. NO reescribas nada todavía. Pregunta solo una cosa, con opciones para tocar: ' +
      '«¿Cómo quieres aportar material al documento?». ' +
      'a) «Tengo casos o datos míos»: pídele que te los cuente; con eso propón en el chat los párrafos con su material, ' +
      'marcando cuáles van. ' +
      'b) «Búscame fuentes reales»: busca con "buscar_en_la_literatura", enséñale las fuentes y, tras su visto bueno, ' +
      'propón los párrafos en el chat. ' +
      'c) «Seguir sin material»: vuelve a llamar a "ver_lo_marcado" con el mismo reporte y "sinMaterial": true. ' +
      'Para a) y b), lee sus párrafos con "ver_mi_documento" y ' + CON_MATERIAL +
      ' No inventes datos ni fuentes ni prometas porcentajes.';
    const similitud = leido.tipo === 'similitud';
    const rojo = leido.tipo === 'rojo';
    const todo = leido.tipo === 'todo';
    const ia = leido.tipo === 'ia';
    const ficha = similitud ? leido.reporteSimilitud : ia ? (leido.reporteIa ?? {}) : {};
    if (!ficha) {
      return (
        'No hay reporte de similitud de Turnitin subido. Si lo tiene, llama a ' +
        '"subir_mi_documento" y dile que lo suba (PDF) por ese enlace.'
      );
    }
    const guardar =
      leido.modo === 'capitulos'
        ? '"reescribir_parrafos" (un capítulo por llamada, con el número de cada párrafo)'
        : '"humanizar_mi_documento" (con el número de cada párrafo)';
    const otraPasada = `${N}${N}${reglasDeOtraPasada({
      leer: leido.modo === 'capitulos' ? '"ver_capitulo" ("texto": true)' : '"ver_mi_documento"',
      guardar,
      cliente,
    })}`;
    const cabeceraBase = todo
      ? leido.modo === 'capitulos'
        ? `Humanizar ${leido.capitulo ? `el capítulo «${leido.capitulo}»` : 'los capítulos guardados'}`
        : `Humanizar «${leido.nombre}» entero`
      : rojo
      ? 'Resaltado en rojo en su Word'
      : ia
      ? `Reporte de IA de ${ficha.fuente === 'huella' ? 'Huella IA' : 'Turnitin'}: ${ficha.porcentaje ?? '*'} %`
      : `Reporte de similitud: ${ficha.porcentaje ?? '?'} %` +
          (ficha.desglose
            ? ` (internet ${ficha.desglose.internet ?? '?'} %, publicaciones ${ficha.desglose.publicaciones ?? '?'} %, ` +
              `trabajos entregados ${ficha.desglose.trabajos ?? '?'} %)`
            : '') +
          (ficha.fuentes?.length
            ? `${N}Fuentes principales: ${ficha.fuentes.slice(0, 8).map((f) => `${f.n}. ${f.nombre} ${f.porcentaje} %`).join(' · ')}`
            : '');
    const cabecera = cabeceraBase + (ia && leido.rondasIa?.length > 1
      ? `${N}Rondas de IA: ${leido.rondasIa.map((p) => `${p ?? '*'} %`).join(' → ')}` : '');
    const avisoPrueba = ia ? avisoDePruebaIa(leido.pruebaIa) : '';
    const limitada = ['prueba', 'medir', 'material', 'sinMedida'].includes(leido.pruebaIa?.fase);
    if (ia && limitada && leido.lineas.length === 0) return `${cabecera}${N}${N}${avisoPrueba}`;
    if (leido.lineas.length === 0 && todo) {
      return (
        `${cabecera} · ${leido.marcados} párrafos · NO QUEDA NINGUNO POR HUMANIZAR.${N}${N}` +
        'Dale su Word con "enlace_del_word" y un informe breve. Que lo pase completo por Turnitin (o por Huella ' +
        'IA) y, si algo sigue marcado, suba ese reporte de IA en PDF por el enlace de "subir_mi_documento" ' +
        '(se trabaja con "ia"), o resalte en rojo esos párrafos ENTEROS y suba ese Word por el mismo enlace. ' +
        'No le prometas ningún porcentaje.' +
        otraPasada
      );
    }
    if (leido.lineas.length === 0 && rojo) {
      return (
        `${cabecera} · ${leido.marcados} párrafos · NO QUEDA NINGUNO POR TRABAJAR.${N}${N}` +
        'Dale su Word con "enlace_del_word" y un informe breve. El resaltado rojo sigue en su Word: que lo ' +
        'quite él cuando lo revise. Que pase el documento completo por Turnitin (o por Huella IA); si vuelve ' +
        'algo marcado, que suba ese reporte de IA en PDF por el enlace de "subir_mi_documento" (se trabaja con ' +
        '"ia"), o resalte en rojo solo esos párrafos ENTEROS y suba ese Word por el mismo enlace. Lo limpio no ' +
        'se toca. No le prometas ningún porcentaje.' +
        otraPasada
      );
    }
    if (leido.lineas.length === 0 && ia) {
      return (
        `${cabecera} · ${leido.marcados} párrafos marcados · NO QUEDA NINGUNO POR TRABAJAR.${N}${N}` +
        'Dale su Word con "enlace_del_word" y un informe breve. Que lo pase otra vez por Turnitin o por Huella ' +
        'IA; si algo sigue marcado, que suba el reporte nuevo (PDF) por el enlace de "subir_mi_documento" y ' +
        'trabajas solo eso con "ver_lo_marcado" ("ia"). No le prometas ningún porcentaje.' +
        otraPasada
      );
    }
    if (leido.lineas.length === 0) {
      return (
        `${cabecera} · ${leido.marcados} párrafos marcados · NO QUEDA NINGUNO POR TRABAJAR.${N}${N}` +
        'Dale su Word con "enlace_del_word" y el informe final. Dile que lo pase otra vez por Turnitin y, si ' +
        'algo sigue marcado, resalte en rojo esos párrafos ENTEROS y suba ese Word por el mismo enlace de ' +
        '"subir_mi_documento". No le prometas ningún porcentaje.'
      );
    }
    // Las reglas y la voz van en TODAS las tandas: puede retomar en otra conversación.
    const reglas =
      (rojo ? `${REGLAS_DEL_ROJO}${N}${N}` : '') +
      `${similitud ? REGLAS_DE_SIMILITUD : ia ? REGLAS_DEL_REPORTE_IA : REGLAS_DE_HUMANIZAR}${N}${N}` +
      (cliente === 'chatgpt' ? `${REGLAS_PARA_CHATGPT}${N}${N}` : '') +
      (leido.voz?.length > 0
        ? `VOZ DEL AUTOR (párrafos suyos; imita esto):${N}${leido.voz.map((v) => `> ${v}`).join(N)}${N}${N}`
        : '');
    const porCapitulo = leido.porCapitulo
      ? ` · por capítulo: ${Object.entries(leido.porCapitulo).map(([c, n]) => `${c} ${n}`).join(', ')}`
      : '';
    return (
      `${cabecera} · ${leido.marcados} párrafos${todo ? '' : ' marcados'} · faltan ${leido.pendientes} · en esta tanda ` +
      `${leido.lineas.length}${porCapitulo}.${N}${N}` +
      reglas + (avisoPrueba ? `${avisoPrueba}${N}${N}` : '') +
      `PÁRRAFOS (lo que va entre paréntesis y corchetes al principio NO es del texto):${N}` +
      `${leido.lineas.join(N)}${N}${N}` +
      (similitud
        ? `Reescríbelos y guárdalos con ${guardar}. Después vuelve a llamar a `
        : ia
        ? `Reescríbelos todos de una vez, sin pedir aprobación, y guárdalos con ${guardar}. Después vuelve a llamar a `
        : `Trabaja en bloques de hasta 10 según el modo elegido (revisar cada bloque, solo el primero o ` +
          `guardar seguido); relee siempre el bloque entero y guarda con ${guardar}. Después vuelve a llamar a `) +
      (leido.modo === 'capitulos' || similitud || rojo || todo || ia
        ? `"ver_lo_marcado" con "reporte": "${leido.tipo}"${leido.capitulo ? ` y "capitulo": "${leido.capitulo}"` : ''}`
        : '"ver_mi_documento" con "solo_marcados": true') +
      (limitada ? '. Respeta la excepción de la prueba antes de rehacer más párrafos.' : ' hasta que no quede ninguno.')
    );
  }

  // ── Subir el Word que escribió por su cuenta ─────────────────────────────
  //
  // Desde la conversación, con un enlace, como el formato: quien pide «humaniza
  // mi documento» no está en la web, y el que hay puede ser una versión vieja.
  server.registerTool(
    'subir_mi_documento',
    {
      title: 'Enlace para subir su documento',
      description:
        `Da un ENLACE para que el tesista suba su Word (.docx) al servidor: ${SU_OBRA} escrita por su ` +
        'cuenta FUERA de la plataforma, para citarla o humanizarla. Dice también si ya hay uno ' +
        'subido, cuál y de qué fecha. ' +
        'SOLO PARA UN DOCUMENTO QUE NO ESTÁ EN EL SERVIDOR: lo que ya se guardó con ' +
        '"guardar_capitulo" NO se sube aquí; se lee con "ver_capitulo" y se descarga con ' +
        '"enlace_del_word". NUNCA le pidas que descargue su Word y lo vuelva a subir. ' +
        'ÚSALA cuando no haya ningún documento subido, o cuando al preguntarle diga que quiere ' +
        'trabajar con uno NUEVO en vez del que está en el servidor. Dale el enlace como enlace que se ' +
        'pulsa, sin escribir la dirección, y dile que vuelva a la conversación cuando lo haya subido; ' +
        'entonces léelo con "ver_mi_documento". Subir uno nuevo reemplaza al anterior, pero conserva ' +
        'las citas y lo humanizado de los párrafos que sigan igual. ' +
        'EL MISMO ENLACE RECIBE EL REPORTE DE SIMILITUD DE TURNITIN EN PDF, también sin Word si su tesis ' +
        'ya está guardada en el proyecto: si quiere BAJAR LA SIMILITUD, dile que lo suba ahí y se trabaja ' +
        'solo lo que Turnitin marcó ("ver_lo_marcado" con "similitud"). TAMBIÉN RECIBE EL REPORTE DE IA, el ' +
        'de Turnitin o el de Huella IA (PDF): es OPCIONAL; con él se humaniza de una vez solo lo marcado ' +
        '("ver_lo_marcado" con "ia"), y sin él, por bloques con "todo" o "rojo". ' +
        'Y RECIBE LAS OBSERVACIONES DE SU ASESOR O DEL JURADO en PDF (la ficha de revisión, el dictamen): ' +
        'si quiere LEVANTAR OBSERVACIONES, dile que suba ahí su Word y ese PDF, y léelas con "ver_observaciones".',
      inputSchema: SIN_ARGUMENTOS,
    },
    async () => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'subir_mi_documento' });
      const userId = licencia.user.id;
      const { productCode } = licencia;

      const ficha = await documentoService.fichaDe(userId, productCode);
      const { url, minutos } = subidaDocumento.enlace({ userId, productCode });
      const enlace = await darEnlace({ texto: 'Haz clic aquí para subir tu documento', url, minutos });

      const hayUno = ficha
        ? `Ahora mismo en el servidor está «${ficha.nombre}», subido el ${fechaCorta(ficha.subidoAt)}, ` +
          `con ${ficha.citados} párrafos citados y ${ficha.humanizados} humanizados. Si sube otro, ` +
          'reemplaza a ese: se conservan las citas y lo humanizado de los párrafos que sigan igual.'
        : 'Todavía no hay ningún documento subido.';
      const reporte =
        (ficha?.reporteSimilitud
          ? ` También tiene subido su reporte de similitud (${ficha.reporteSimilitud.porcentaje ?? '?'} %).`
          : '') +
        (ficha?.reporteIa
          ? ` Y su reporte de IA de ${ficha.reporteIa.fuente === 'huella' ? 'Huella IA' : 'Turnitin'} ` +
            `(${ficha.reporteIa.porcentaje ?? '*'} %).`
          : '') +
        (ficha?.observaciones
          ? ` Y las observaciones de su asesor («${ficha.observaciones.nombre}», del ` +
            `${fechaCorta(ficha.observaciones.subidoAt)}).`
          : '');

      return texto(
        `${hayUno}${reporte}${N}${N}Enlace para subir su Word (.docx, hasta 40 MB) y, si los tiene, sus ` +
          `reportes en PDF (el de similitud de Turnitin, o el de IA de Turnitin o de Huella IA) o las ` +
          `observaciones de su asesor en PDF:${N}${enlace}${N}${N}` +
          'Para LEVANTAR OBSERVACIONES, dile que suba su Word y el PDF de las observaciones; cuando avise que ' +
          `los subió, llama a "ver_observaciones".${N}${N}` +
          'Para BAJAR LA SIMILITUD, dile que suba el reporte de similitud (y su Word, si la tesis no está ' +
          'guardada en el proyecto); cuando avise que lo subió, llama a "ver_lo_marcado" con "similitud". ' +
          'Para HUMANIZAR, el reporte de IA es OPCIONAL: si sube el de Turnitin o el de Huella IA, llama a ' +
          '"ver_lo_marcado" con "ia" y se trabaja de una vez solo lo marcado; sin reporte, cuando suba su Word, ' +
          'con "todo" (o "rojo" si resaltó en rojo lo que quiere humanizar).' +
          `${N}${N}${COMPLETAR_EN_LAS_FASES}`,
      );
    },
  );

  // ── Citar el Word que escribió por su cuenta ─────────────────────────────
  //
  // Quien llega con la tesis ya escrita la sube por el enlace de aquí. Claude la
  // lee por párrafos, busca fuentes, le enseña un resumen y guarda dónde va cada
  // cita. Las citas se escriben DENTRO de su mismo Word al descargarlo (ver
  // `project.documento`): su formato, sus tablas y sus figuras no se tocan.
  server.registerTool(
    'ver_mi_documento',
    {
      title: 'Leer el documento que subió',
      description:
        `Lee el Word que el tesista SUBIÓ con el enlace de "subir_mi_documento": ${SU_OBRA} ya ` +
        'escrita por su cuenta, para ponerle las citas o para humanizarla. Devuelve los párrafos ' +
        'numerados (¶12) por tandas. ÚSALA cuando diga «cita mi documento», «ponle las ' +
        'referencias», «humaniza mi documento», «ya subí mi tesis», o cuando "mi_proyecto" diga ' +
        'que hay un documento subido. ' +
        'NO ES EL DOCUMENTO DEL MÉTODO: lo escrito con vosotros y guardado con "guardar_capitulo" ' +
        'se lee con "ver_capitulo" ("texto": true), se humaniza reescribiéndolo y se vuelve a ' +
        'guardar con "guardar_capitulo", y el Word se lo das con "enlace_del_word". Para eso NO ' +
        'hace falta que descargue ni suba nada, y en su perfil de la web no hay ninguna descarga ' +
        'ni ningún recuadro para subirlo. ' +
        COMPLETAR_EN_LAS_FASES +
        'Es SU Word en el servidor: NO le pidas que te lo adjunte en el chat ni lo edites tú con ' +
        'python-docx, que le mueve el formato. ' +
        'ANTES DE CITAR O HUMANIZAR, PREGÚNTALE si trabajas con el documento que ya está en el ' +
        'servidor (dile cuál y de qué fecha) o si quiere subir uno nuevo; si es nuevo, o no hay ' +
        'ninguno, dale el enlace de "subir_mi_documento" y espera a que diga que lo subió. ' +
        'PARA HUMANIZARLO no lo leas entero: usa "ver_lo_marcado" ("rojo" si lo resaltó, "todo" si no), ' +
        'trabaja en bloques de hasta 10 párrafos según el modo elegido (revisar cada bloque, solo el primero ' +
        'o guardar seguido y revisar al final) y guarda con ' +
        '"humanizar_mi_documento". ' +
        CIERRE_DE_LA_DESCRIPCION,
      guia:
        `Lee el Word que el tesista SUBIÓ con el enlace de "subir_mi_documento": ${SU_OBRA} ya ` +
        'escrita por su cuenta, para ponerle las citas o para humanizarla. Devuelve los párrafos ' +
        'numerados (¶12) por tandas. ÚSALA cuando diga «cita mi documento», «ponle las ' +
        'referencias», «humaniza mi documento», «ya subí mi tesis», o cuando "mi_proyecto" diga ' +
        'que hay un documento subido. ' +
        'NO ES EL DOCUMENTO DEL MÉTODO: lo escrito con vosotros y guardado con "guardar_capitulo" ' +
        'se lee con "ver_capitulo" ("texto": true), se humaniza reescribiéndolo y se vuelve a ' +
        'guardar con "guardar_capitulo", y el Word se lo das con "enlace_del_word". Para eso NO ' +
        'hace falta que descargue ni suba nada, y en su perfil de la web no hay ninguna descarga ' +
        'ni ningún recuadro para subirlo. ' +
        COMPLETAR_EN_LAS_FASES +
        'Es SU Word en el servidor: NO le pidas que te lo adjunte en el chat ni lo edites tú con ' +
        'python-docx, que le mueve el formato. ' +
        'ANTES DE CITAR O HUMANIZAR, PREGÚNTALE si trabajas con el documento que ya está en el ' +
        'servidor (dile cuál y de qué fecha) o si quiere subir uno nuevo; si es nuevo, o no hay ' +
        'ninguno, dale el enlace de "subir_mi_documento" y espera a que diga que lo subió. ' +
        'PARA HUMANIZARLO no lo leas entero: usa "ver_lo_marcado" ("rojo" si lo resaltó, "todo" si no), ' +
        'trabaja en bloques de hasta 10 párrafos según el modo elegido (revisar cada bloque, solo el primero ' +
        'o guardar seguido y revisar al final) y guarda con ' +
        '"humanizar_mi_documento". ' +
        'CÓMO SE CITA, EN ORDEN: ' +
        '1) Si la norma no está elegida, PREGÚNTASELA y guárdala con "guardar_avance" ' +
        '(estiloCitas); las de notas al pie no sirven para un documento subido. ' +
        '2) Lee el documento entero, tanda a tanda. ' +
        '3) Para cada afirmación que necesite respaldo busca fuente: "mis_fuentes" y ' +
        '"buscar_fuentes" (su Zotero y la biblioteca de Acosta, de artículos indexados en Scopus) ' +
        'y "buscar_en_la_literatura" (OpenAlex). ' +
        sinBuscarEnLaWeb +
        '4) ANTES DE GUARDAR NADA, enséñale un resumen: cuántas citas pondrás y con qué fuentes, ' +
        'qué fuentes nuevas añadirías a su biblioteca —añade con "anadir_a_mis_fuentes" SOLO las ' +
        'que apruebe— y qué afirmaciones quedarían [FALTA FUENTE]. ' +
        '5) Con su visto bueno, guarda con "citar_mi_documento". ' +
        '6) Dale el enlace con "enlace_del_word". ' +
        'NUNCA inventes una fuente: lo que no tenga respaldo va [FALTA FUENTE]. ' +
        'Si el tesista resaltó en rojo lo que hay que humanizar, usa "ver_lo_marcado" con "reporte": "rojo".',
      guiaApertura: (args) => args.desde === undefined,
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          desde: {
            type: 'integer',
            minimum: 1,
            description:
              'Número de párrafo desde el que seguir leyendo. La primera vez, nada: la respuesta ' +
              'dice desde dónde pedir la tanda siguiente.',
          },
          solo_marcados: {
            type: 'boolean',
            description:
              'true para humanizar: lo resaltado en rojo o, si no hay, toda la prosa aún sin humanizar, con ' +
              'las reglas. La tanda siguiente se pide volviendo a llamar igual, sin "desde".',
          },
          guia: { type: 'boolean', description: 'true: devuelve solo cómo se usa esta herramienta, sin hacer nada más.' },
        },
        additionalProperties: false,
      }),
    },
    async ({ desde, solo_marcados: soloMarcados }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'ver_mi_documento' });

      const leido = await documentoService.ver(licencia.user.id, licencia.productCode, { desde, soloMarcados, pausarGenerico: false });
      // Una licencia, un tema: un Word de otro tema SÍ se humaniza (6-dic-2026),
      // con un aviso de que no va a las fases; sin tema guardado, el título se
      // toma de aquí si es de su investigación. Solo en la primera tanda.
      const avisoOtroTema = leido && !desde ? await avisoDeDocumentoDeOtroTema() : '';
      const temaPorGuardar = leido && !desde ? avisoOtroTema || (await avisoDeTemaPorGuardar()) : '';
      if (leido && soloMarcados) return texto(temaPorGuardar + respuestaMarcados(leido));
      if (!leido) {
        /**
         * Sin documento subido, pero con capítulos guardados, el texto que quiere
         * humanizar ya está aquí. Callándolo, el asistente mandaba a descargar el
         * Word y a volver a subirlo —y, como en la web no hay dónde, al perfil a
         * buscar una descarga que no existe.
         */
        const enElMetodo = await projectService.enlaceDelWord(
          licencia.user.id,
          licencia.productCode,
        );
        return texto(
          'El tesista no ha subido ningún documento.' +
            (enElMetodo
              ? `${N}${N}PERO SÍ HAY TEXTO GUARDADO EN EL MÉTODO. Si lo que quiere citar o humanizar ` +
                'es lo que escribisteis juntos, NO es este documento y NO tiene que descargar ni ' +
                'subir nada: léelo con "ver_capitulo" ("texto": true), reescríbelo, guárdalo con ' +
                '"guardar_capitulo" y dale su Word aquí mismo con "enlace_del_word". ' +
                `PREGÚNTASELO antes de darle ningún enlace de subida.${N}${N}` +
                'Solo si trae un Word escrito FUERA de la plataforma, llama a "subir_mi_documento" ' +
                'y dale el enlace; cuando diga que lo subió, vuelve a leerlo con esta herramienta.'
              : ' Llama a "subir_mi_documento" y dale el enlace para que suba su Word (.docx); ' +
                'cuando diga que lo subió, vuelve a leerlo con esta herramienta.'),
        );
      }

      // La primera tanda de la conversación empieza por la pregunta: el documento
      // del servidor puede ser una versión vieja, y humanizar sobre ella es perder
      // el trabajo cuando suba la buena.
      const pregunta = desde
        ? ''
        : `ANTES DE TRABAJAR: si en esta conversación todavía no se lo preguntaste, PREGÚNTALE si ` +
          `trabajas con «${leido.nombre}», subido el ${fechaCorta(leido.subidoAt)}, o si quiere subir ` +
          'una versión nueva. Si es nueva, llama a "subir_mi_documento", dale el enlace y espera a que ' +
          `diga que lo subió antes de seguir.${N}${N}${COMPLETAR_EN_LAS_FASES}${N}${N}`;

      const { norma } = leido;
      const lineaDeNorma =
        norma.familia === 'notas'
          ? `Norma: ${norma.nombre}, de notas al pie, que NO se puede aplicar a un documento subido. ` +
            'Pregúntale otra y guárdala con "guardar_avance" (estiloCitas).'
          : norma.elegida
            ? `Norma: ${norma.nombre}.`
            : `Norma: sin elegir (saldría en ${norma.nombre}). PREGÚNTALE cuál le piden y guárdala con ` +
              '"guardar_avance" (estiloCitas) antes de citar.';

      const observaciones = desde
        ? null
        : (await documentoService.fichaDe(licencia.user.id, licencia.productCode))?.observaciones;

      const tanda =
        leido.lineas.length > 0
          ? leido.lineas.join(N)
          : `No hay párrafos desde el ¶${desde}: el documento va del ¶${leido.primero} al ¶${leido.ultimo}.`;

      return texto(
        temaPorGuardar +
        pregunta +
        `Documento: «${leido.nombre}» · ${leido.total} párrafos con texto (¶${leido.primero} a ` +
          `¶${leido.ultimo}) · ${leido.citados} ya citados · ${leido.humanizados} humanizados.${N}` +
          `${lineaDeNorma}${N}` +
          (leido.enRojo > 0
            ? `Tiene ${leido.enRojo} párrafos resaltados en rojo ([en rojo], [en parte en rojo]). Si lo rojo es lo ` +
              `que quiere humanizar, no leas así: llama a "ver_lo_marcado" con "reporte": "rojo".${N}`
            : '') +
          (leido.reporteSimilitud
            ? `Tiene subido su reporte de similitud (${leido.reporteSimilitud.porcentaje ?? '?'} %): para BAJARLA, ` +
              `llama a "ver_lo_marcado" con "reporte": "similitud".${N}`
            : '') +
          (observaciones
            ? `Tiene subidas las observaciones de su asesor («${observaciones.nombre}»): para LEVANTARLAS, ` +
              `léelas con "ver_observaciones".${N}`
            : '') +
          N +
          `${tanda}${N}${N}` +
          (leido.siguiente
            ? `SIGUE: pide "desde": ${leido.siguiente} para la tanda siguiente.${N}${N}`
            : `Es el final del documento.${N}${N}`) +
          'Los marcados [citado] ya tienen sus marcas guardadas; los [humanizado] salen con su ' +
          'texto nuevo, y [APARTE] es donde se partió un párrafo. Lo que va entre corchetes al ' +
          'principio de cada línea NO es del texto: no lo copies. [Título], [tabla] y ' +
          '[referencias] no se humanizan, [en rojo] y [en parte en rojo] son lo que resaltó en rojo en su Word, y ' +
          '[no se reescribe] lleva algo (un enlace, una imagen, una ecuación) que solo puede ' +
          'cambiar el tesista en su Word. LAS CITAS DE ZOTERO O MENDELEY NO IMPIDEN REESCRIBIR: ' +
          'el párrafo se humaniza o se mejora con "humanizar_mi_documento" copiando cada cita ' +
          'tal cual sale aquí («[1]», «(Tinto, 1975)») junto a su afirmación, y el campo de ' +
          'Zotero vuelve a ese sitio intacto. No le digas que no puedes tocar esos párrafos. ' +
          'No guardes nada hasta haberle enseñado lo que vas a guardar y tener su visto bueno.' +
          (leido.humanizados > 0 && (!desde || desde <= leido.primero)
            ? `${N}${N}${reglasDeOtraPasada({
                leer: 'esta herramienta, tanda a tanda',
                guardar: '"humanizar_mi_documento" (con el número de cada párrafo)',
                cliente,
              })}`
            : ''),
      );
    },
  );

  // ── Las observaciones de su asesor (11-dic-2026) ─────────────────────────
  //
  // Suben por el mismo enlace del documento: un PDF que no es un reporte de
  // Turnitin se guarda como observaciones. Aquí Claude las lee para levantarlas
  // una por una sobre el Word subido, con "humanizar_mi_documento".
  server.registerTool(
    'ver_observaciones',
    {
      title: 'Leer las observaciones de su asesor',
      description:
        'Lee las observaciones de su asesor o del jurado (la ficha de revisión, el dictamen) que el tesista ' +
        'subió en PDF con el enlace de "subir_mi_documento". ÚSALA cuando diga «levanta las observaciones», ' +
        '«mi asesor me observó», «ya subí las observaciones». Si no hay ninguna subida, dale el enlace de ' +
        '"subir_mi_documento" para que suba el PDF (y su Word). Si las tiene en foto o en un PDF escaneado, ' +
        'que las adjunte en el chat. Las observaciones largas salen por partes.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          parte: {
            type: 'integer',
            minimum: 1,
            description: 'La parte que leer. La primera vez, nada: la respuesta dice si hay más.',
          },
        },
        additionalProperties: false,
      }),
    },
    async ({ parte }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'ver_observaciones' });
      const leidas = await documentoService.verObservaciones(licencia.user.id, licencia.productCode, parte ?? 1);
      if (!leidas) {
        return texto(
          'El tesista no ha subido observaciones. Llama a "subir_mi_documento" y dale el enlace para que suba ' +
            'el PDF de las observaciones de su asesor y su Word; cuando diga que los subió, vuelve a llamar aquí. ' +
            'Si las tiene en foto o en un PDF escaneado, que las adjunte en el chat.',
        );
      }
      const ficha = await documentoService.fichaDe(licencia.user.id, licencia.productCode);
      const documento = ficha
        ? `Su Word subido: «${ficha.nombre}», del ${fechaCorta(ficha.subidoAt)}.`
        : 'No hay ningún Word subido. Si su tesis está guardada en el método, las observaciones se levantan ' +
          'sobre sus capítulos ("ver_capitulo" y "guardar_capitulo"); si la escribió fuera, que suba su Word ' +
          'con el enlace de "subir_mi_documento".';
      return texto(
        `Observaciones: «${leidas.nombre}», subidas el ${fechaCorta(leidas.subidoAt)} · parte ${leidas.parte} de ` +
          `${leidas.partes}.${N}${documento}${N}${N}` +
          `${leidas.texto}${N}${N}` +
          (leidas.parte < leidas.partes
            ? `SIGUE: lee la parte ${leidas.parte + 1} con "parte": ${leidas.parte + 1} antes de empezar.${N}${N}`
            : '') +
          'CÓMO SE LEVANTAN: 1) Hazle una lista corta y numerada de lo que pide su asesor, en palabras ' +
          'sencillas, y sepárala en lo que corriges tú en el texto y lo que tiene que hacer él en su Word. ' +
          '2) Lo del texto: busca cada párrafo con "ver_mi_documento", enséñale el antes y el después y, con su ' +
          'visto bueno, guárdalo con "humanizar_mi_documento", de una observación a la vez. Esa herramienta no ' +
          'deja cambiar cifras, años, apellidos citados, títulos, tablas ni referencias: eso díselo como cambio ' +
          'que hace él, con el texto exacto que debe poner. 3) Lo de forma (letra, márgenes, índice, ' +
          'numeración): dale los pasos en Word; el índice automático se arregla con clic derecho → «Actualizar ' +
          'campos» → «Actualizar toda la tabla». 4) No inventes datos, fuentes ni resultados que el asesor ' +
          'pida y él no tenga: díselo como pendiente suyo. 5) Al terminar, dale su Word con "enlace_del_word" y ' +
          'un resumen: qué observación se levantó, dónde, y qué le queda por hacer.',
      );
    },
  );

  server.registerTool(
    'citar_mi_documento',
    {
      title: 'Guardar las citas del documento subido',
      description:
        'Guarda dónde va cada cita en el documento que subió el tesista. Manda cada párrafo con su ' +
        'número y su texto COPIADO TAL CUAL de "ver_mi_documento", con las marcas añadidas donde ' +
        'va cada cita: «…afecta al rendimiento [AR97D22F86].»; «[AR97D22F86:n]» detrás del autor ' +
        'si su nombre ya está en la frase («Braun y Clarke [AR97D22F86:n] proponen»); ' +
        '«[AR97D22F86:p. 45]» con página; y «[FALTA FUENTE]» donde no hay fuente. ' +
        'NO CAMBIES NI UNA PALABRA ni corrijas nada: solo se añaden marcas, y un párrafo con el ' +
        'texto cambiado se rechaza. Usa SOLO claves que te haya dado una búsqueda. ' +
        'Manda solo los párrafos que llevan marcas, hasta 40 por llamada; uno mandado sin marcas ' +
        'pierde las que tuviera. ' +
        'NO LA USES sin haberle enseñado antes el resumen y tener su visto bueno. ' +
        'El Word no se toca ahora: las citas y la lista de referencias se escriben al descargarlo, ' +
        'en la norma del proyecto, así que cambiar de norma no obliga a volver a citar.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          parrafos: {
            type: 'array',
            minItems: 1,
            maxItems: 40,
            description: 'Los párrafos con sus marcas.',
            items: {
              type: 'object',
              properties: {
                p: { type: 'integer', minimum: 1, description: 'El número del párrafo: 12 para ¶12.' },
                texto: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 8000,
                  description: 'El texto del párrafo tal cual, con las marcas añadidas.',
                },
              },
              required: ['p', 'texto'],
              additionalProperties: false,
            },
          },
        },
        required: ['parrafos'],
        additionalProperties: false,
      }),
    },
    async ({ parrafos }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'citar_mi_documento' });

      try {
        const r = await documentoService.citar(licencia.user.id, licencia.productCode, parrafos);
        if (!r) {
          return texto(
            'No hay ningún documento subido, así que no se ha guardado nada. Llama a ' +
              '"subir_mi_documento" y dale el enlace para que lo suba.',
          );
        }

        const rechazos =
          r.rechazados.length > 0
            ? `${N}${N}RECHAZADOS (${r.rechazados.length}), corrígelos y vuelve a mandarlos:${N}` +
              r.rechazados.map((x) => `¶${x.p}: ${x.motivo}`).join(N)
            : '';

        return texto(
          `Guardados ${r.guardados} párrafos.${rechazos}${N}${N}` +
            `El documento lleva ahora ${r.citas} citas en ${r.parrafos} párrafos, y ${r.faltas} ` +
            `[FALTA FUENTE]. Saldrán en ${r.norma.nombre}` +
            (r.norma.elegida ? '.' : ', que es la de por defecto: si no se la preguntaste, hazlo.') +
            `${N}${N}Cuando termines, dale su Word con "enlace_del_word". Lo marcado [FALTA FUENTE] ` +
            'sale resaltado en amarillo para que lo encuentre.',
        );
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudieron guardar las citas del documento');
        return texto(
          'NO se pudieron guardar las citas: error del servidor. Vuelve a intentarlo; si insiste, ' +
            'avísale de que no han quedado guardadas.',
        );
      }
    },
  );

  // ── Humanizar el Word que subió ──────────────────────────────────────────
  //
  // El humanizador trabajaba sobre una copia adjunta en el chat y la editaba con
  // python-docx, que al cambiar el texto de un párrafo le borra el formato. Aquí
  // guarda el texto nuevo de cada párrafo, y el servidor lo escribe dentro del
  // mismo Word al descargarlo, conservando estilo, cursivas y notas al pie (ver
  // `project.reescritura`).
  server.registerTool(
    'humanizar_mi_documento',
    {
      title: 'Guardar los párrafos humanizados del documento subido',
      // En tono de manual, no de órdenes: ChatGPT mostraba «Instrucción sospechosa» en rojo al
      // pedir permiso con la descripción anterior, que mandaba al modelo cómo trabajar (9-dic-2026).
      // El cómo trabajar va en la respuesta de "ver_lo_marcado".
      description:
        'Guarda el texto nuevo de párrafos del Word que el tesista subió (el que muestra ' +
        '"ver_mi_documento"), para humanizarlo, mejorar su redacción o levantar una observación. ' +
        'Recibe cada párrafo con su número y su texto completo, hasta 40 por llamada, y en ' +
        '"deshacer" los números de los que vuelven a su texto original. El Word subido no se ' +
        'sobrescribe: el servidor escribe los párrafos nuevos al descargarlo con "enlace_del_word", ' +
        'con el mismo estilo, letra, cursivas y notas al pie. ' +
        'Qué rechaza: un párrafo que cambia cifras o años, lo que va entre comillas o los apellidos ' +
        'citados; que añade corchetes o avisos; que pierde o añade marcas de cita [AR…] o [FALTA FUENTE], ' +
        'o citas de Zotero y Mendeley («[1]», «(Tinto, 1975)»), que se copian tal cual junto a su ' +
        'afirmación; y títulos, tablas, rótulos, referencias o párrafos marcados [no se reescribe]. ' +
        'Un dato nuevo solo entra si el tesista aprobó ese párrafo y va en "material" con su origen. ' +
        'Un párrafo se parte en dos con [APARTE] donde va el corte. ' +
        'Qué devuelve: los guardados, los rechazados con su motivo, avisos sobre el estilo y las ' +
        'muletillas de todo lo humanizado. ' +
        'Se usa por bloques de hasta 10 párrafos, según el modo elegido por el tesista: revisar cada ' +
        'bloque y guardar solo lo que apruebe, revisar el primero y guardar seguido, o hacerlo todo y ' +
        'revisar al final; con un reporte de IA subido, lo marcado se guarda de una vez. Un Word distinto se sube con el enlace de "subir_mi_documento". ' +
        'Es SOLO PARA EL WORD SUBIDO: el texto guardado en el método se lee con "ver_capitulo" y se ' +
        'guarda con "guardar_capitulo", sin descargar ni volver a subir nada. En IEEE, si cambia el orden de las citas, el tesista pulsa Refresh en la ' +
        'pestaña de Zotero de su Word para renumerar.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          parrafos: {
            type: 'array',
            maxItems: 40,
            description: 'Los párrafos humanizados.',
            items: {
              type: 'object',
              properties: {
                p: { type: 'integer', minimum: 1, description: 'El número del párrafo: 12 para ¶12.' },
                texto: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 16000,
                  description: 'El texto nuevo del párrafo entero, con sus marcas de cita si las tenía.',
                },
                intocables: CAMPO_INTOCABLES,
                material: CAMPO_MATERIAL,
              },
              required: ['p', 'texto'],
              additionalProperties: false,
            },
          },
          deshacer: {
            type: 'array',
            maxItems: 40,
            items: { type: 'integer', minimum: 1 },
            description: 'Números de párrafo que vuelven a su texto original.',
          },
        },
        additionalProperties: false,
      }),
    },
    async ({ parrafos, deshacer }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'humanizar_mi_documento' });

      if ((parrafos?.length ?? 0) + (deshacer?.length ?? 0) === 0) {
        return texto('No has mandado nada: pasa los párrafos en "parrafos" o sus números en "deshacer".');
      }

      try {
        // Con ChatGPT los moldes se rechazan: los avisos no los corregía (prueba del 9-dic-2026).
        const r = await documentoService.humanizar(licencia.user.id, licencia.productCode, parrafos, deshacer, {
          estricto: cliente === 'chatgpt',
        });
        if (!r) {
          return texto(
            'No hay ningún documento subido, así que no se ha guardado nada. Llama a ' +
              '"subir_mi_documento" y dale el enlace para que lo suba.',
          );
        }

        const rechazos =
          r.rechazados.length > 0
            ? `${N}${N}RECHAZADOS (${r.rechazados.length}), NO se guardaron. Corrígelos y vuelve a mandarlos, ` +
              `o dile al tesista por qué no se pueden:${N}` +
              r.rechazados.map((x) => `¶${x.p}: ${x.motivo}`).join(N)
            : '';
        const avisos =
          r.avisos.length > 0
            ? `${N}${N}AVISOS (ya guardados; ${['medir', 'material', 'sinMedida'].includes(r.pruebaIa?.fase) ? 'revísalos tras medir la prueba' : 'rehazlos y vuelve a mandarlos'}):${N}${r.avisos.join(N)}`
            : '';
        // Huella IA mide lo recién guardado (11-dic-2026): lo que da alto se rehace UNA vez ahora mismo.
        const lista = (xs) => xs.map((x) => `¶${x.p}`).join(', ');
        const porHuella = ['medir', 'material', 'sinMedida'].includes(r.pruebaIa?.fase) ? '' :
          (r.huella?.altos?.length > 0
            ? `${N}${N}HUELLA IA, el detector, todavía ve como IA: ${lista(r.huella.altos)}. ANTES DE SEGUIR, ` +
              'rehaz cada uno una vez desde la idea con la misma receta: otra forma de empezar, otro orden de las ' +
              'ideas y otra manera de unir las oraciones (nada de frases cortas), y vuelve a mandarlos aquí. No se ' +
              'lo cuentes al tesista como un problema: es parte del trabajo.'
            : '') +
          (r.huella?.siguen?.length > 0
            ? `${N}${N}HUELLA IA sigue viendo como IA ${lista(r.huella.siguen)} aunque ya se rehicieron: NO los ` +
              'rehagas más (pulir de más sube la IA). Nómbralos en el informe final como los primeros que conviene ' +
              'mirar en el reporte.'
            : '');
        const muletillas =
          r.muletillas.length > 0
            ? `${N}${N}MULETILLAS en todo lo humanizado del documento (cámbialas en lo que sigue y, si puedes, ` +
              `en lo ya guardado):${N}` +
              r.muletillas.map((m) => `«${m.frase}» ${m.veces} veces`).join(' · ')
            : '';
        const porCitar =
          r.porCitar?.length > 0
            ? `${N}${N}FALTA CITAR ${r.porCitar.map((p) => `¶${p}`).join(', ')}: llevan datos de una fuente y todavía no su ` +
              'cita. Ponla ahora con "citar_mi_documento" y la clave [AR…] que te dio la búsqueda; sin ella la fuente no ' +
              'sale en la lista de referencias.'
            : '';
        const siguiente =
          r.pruebaIa?.fase && ['prueba', 'medir', 'material', 'sinMedida'].includes(r.pruebaIa.fase)
            ? avisoDePruebaIa(r.pruebaIa)
            : r.marcadosPendientes === null
            ? 'Si quedan párrafos por humanizar, trabaja el bloque siguiente según el modo elegido con "ver_lo_marcado" ("reporte": ' +
              '"todo"). Al terminar, dale su Word con "enlace_del_word" para que lo revise: es su mismo ' +
              'documento con su formato. No le armes tú otro Word.'
            : r.marcadosPor === 'ia'
              ? r.marcadosPendientes > 0
                ? `Quedan ${r.marcadosPendientes} párrafos que marcó su reporte de IA: sigue de una vez con ` +
                  '"ver_lo_marcado" ("reporte": "ia").'
                : 'Ya no queda ningún párrafo de los que marcó su reporte de IA. Dale su Word con ' +
                  '"enlace_del_word" y el informe final.'
              : r.marcadosPendientes > 0
                ? `Quedan ${r.marcadosPendientes} párrafos resaltados en rojo sin humanizar: trabaja el bloque ` +
                  'siguiente según el modo elegido con "ver_lo_marcado" ("reporte": "rojo").'
                : 'Ya no queda ningún párrafo resaltado en rojo sin humanizar. Dale su Word con ' +
                  '"enlace_del_word" y el informe final.';

        return texto(
          `Guardados ${r.guardados} párrafos` +
            (r.deshechos > 0 ? `, ${r.deshechos} devueltos a su texto original` : '') +
            `.${rechazos}${avisos}${porHuella}${muletillas}${N}${N}` +
            `El documento lleva ahora ${r.humanizados} párrafos humanizados` +
            (r.partidos > 0 ? `, ${r.partidos} de ellos partidos en dos` : '') +
            `.${porCitar}${N}${N}${siguiente}`,
        );
      } catch (error) {
        logger.error({ err: error, licenseId: licencia.id }, 'No se pudieron guardar los párrafos humanizados');
        return texto(
          'NO se pudieron guardar los párrafos: error del servidor. Vuelve a intentarlo; si insiste, ' +
            'avísale de que no han quedado guardados.',
        );
      }
    },
  );

  // ── El formato de su universidad ─────────────────────────────────────────
  //
  // El recuadro «Subir formato» del perfil se quitó: lo pregunta Claude y, si lo
  // hay, da un enlace para subirlo, como el de la matriz de R. El Word del
  // servidor lo aplica solo (ver `project.plantilla` y `project.plantilla-partes`).
  //
  // Cambiarlo y quitarlo también se hacen por aquí, y hay que decirlo: como la
  // descripción solo hablaba de subirlo, a quien pedía quitar el suyo Claude le
  // contestaba que entrara al panel —donde no hay nada— o le daba el cambio por
  // hecho sin llamar a nadie, y el Word seguía saliendo con el formato viejo.
  const CAMBIAR_O_QUITAR =
    ' CAMBIAR o QUITAR el formato se hace DESDE AQUÍ: en su perfil no hay ningún recuadro del ' +
    'formato, así que NO lo mandes a su perfil ni al panel a buscarlo. Si quiere poner otro, o ' +
    'quitarlo él mismo, llámala sin argumentos y dale el enlace: esa página sirve para las dos ' +
    'cosas. Si dice «quita el formato de mi universidad», «borra el formato que subí», «ya no ' +
    'quiero ese formato» o «que el Word salga con el formato por defecto», llámala con quitar en ' +
    'verdadero. NUNCA le digas que quedó quitado ni cambiado sin haber llamado y leído lo que ' +
    'devuelve: si la llamada no se hizo, el formato sigue puesto y su Word sigue saliendo con él.';

  const AJUSTAR =
    ' AJUSTAR el formato con indicaciones: si te dice cómo debe ir —«Times 12, doble espacio», ' +
    '«márgenes de 2,54», «títulos en APA», «los títulos en negro»—, o te pega o adjunta las ' +
    'indicaciones de formato o la guía de su facultad, LEE tú esas indicaciones y llama con ' +
    '"ajustes": el servidor las aplica sobre su formato (o sobre el formato por defecto si no subió ' +
    'ninguno) y conserva su portada, encabezado y pie. Pasa SOLO lo que se pidió o lo que dice la ' +
    'guía, nunca lo que supones. Si además quiere SU portada, esa solo llega subiendo el .docx por ' +
    'el enlace. NO le armes un .docx ni una plantilla en el chat: el formato vive en el servidor y ' +
    'un archivo hecho aquí no llega a su Word. Si sube un formato nuevo por el enlace, los ' +
    'ajustes anteriores se pierden: vuelve a llamar con ellos.';

  /** Lo que se le dice tras ponerle un formato de la biblioteca. */
  async function mensajeDeLaBiblioteca({ formato, mensaje, esquema }) {
    const { url, minutos } = subidaFormato.enlace({ userId: licencia.user.id, productCode: licencia.productCode });
    const capitulos =
      esquema === 'puesto'
        ? ' Y con él, los capítulos de la guía de su universidad: su Word ya sale con esa estructura ' +
          '(enséñasela con "estructura_de_la_tesis").'
        : esquema === 'ya-tenia'
          ? ' Los capítulos no se tocaron: ya tenía su propia estructura.'
          : '';
    return (
      `Formato de la biblioteca puesto: «${formato.etiqueta}». ${mensaje}${capitulos}${N}${N}` +
      'Díselo así, con el nombre del formato. Si no es el de su facultad o su grado, puede subir el ' +
      'suyo con este enlace, que reemplaza al de la biblioteca:' +
      `${N}${await darEnlace({ texto: 'Haz clic aquí para subir tu formato', url, minutos })}`
    );
  }

  // La biblioteca de formatos (28-oct, ver `modules/formatos`): solo en tesis y
  // TSP. En informe y artículo la plantilla es del curso, la empresa o la
  // revista, y su herramienta sigue exactamente igual.
  // El libro tampoco: es tipo tesis, pero no tiene universidad ni facultad.
  const conBiblioteca = perfil.tipo === 'tesis' && perfil.modalidad !== 'libro';
  const BIBLIOTECA =
    ' LA BIBLIOTECA: el servidor ya tiene el formato de muchas universidades. Si todavía no tiene ' +
    'formato y sabes de qué universidad es, llama con "universidad" (como él la dijo: «UCV», «César ' +
    'Vallejo») y, si lo sabes, "grado"; si no lo sabes, PREGÚNTASELO primero. Con uno solo, el servidor ' +
    'se lo pone directamente; con varios te da las opciones: pregúntale con opciones cuál es el suyo y ' +
    'llama con "formatoBiblioteca" y el id elegido. Si no está en la biblioteca, dale el enlace para ' +
    'subir el suyo.';

  // Qué es y cuándo usarla, según el perfil: va en la descripción y en la guía.
  const QUE_ES_EL_FORMATO =
    perfil.tipo === 'informe'
      ? 'La plantilla de Word para el informe —la que dio su docente o su instituto, o la ' +
        'plantilla de informes de la empresa—, que el Word del servidor aplica solo: títulos, ' +
        'fuentes, márgenes, encabezado, pie de página y la portada llenada con sus datos (curso, ' +
        'docente e integrantes; o empresa, destinatario, quién lo prepara y periodo, si la ' +
        'plantilla los pide). ' +
        'PREGÚNTALE UNA VEZ, al armar el esquema o antes de darle su Word, si le dieron una ' +
        'plantilla o un formato. ÚSALA también cuando diga «tengo la plantilla del curso», ' +
        '«mi profe nos dio un formato» o «la empresa tiene su formato de informes». ' +
        'Sin argumentos dice si ya hay uno puesto y da un ENLACE para subirlo o cambiarlo: dáselo ' +
        'como enlace que se pulsa, sin escribir la dirección, y dile que vuelva cuando lo haya subido; entonces llámala otra vez para ' +
        'confirmar qué se tomó. ' +
        'OJO, no la confundas con "material_del_curso": aquí va la plantilla DE FORMATO, y allí la ' +
        'consigna, la rúbrica o el índice que se leen. ' +
        'NO le pidas que te pegue ni te adjunte el formato en el chat, no lo copies tú a mano y no ' +
        'le armes un Word con ese formato: lo aplica el servidor. Si no tiene formato, no insistas.'
      : perfil.tipo === 'articulo'
        ? 'La plantilla o el formato de Word del ARTÍCULO —la plantilla de la revista a la que lo ' +
          'envía (template, guía de autores en Word) o el formato que le pidió su universidad—, que ' +
          'el Word del servidor aplica solo: títulos, fuentes, márgenes, encabezado y pie de página. ' +
          'ÚSALA SIEMPRE que diga «quiero subir el formato de mi artículo», «tengo la plantilla de la ' +
          'revista», «la revista tiene template» o «quiero que salga con el formato de la revista»: ' +
          'la subida es por el enlace de esta herramienta, NO adjuntando el archivo en el chat. ' +
          'PREGÚNTALE UNA VEZ, al elegir revista o antes de darle su Word, si la revista tiene ' +
          'plantilla. ' +
          'Sin argumentos dice si ya hay uno puesto y da un ENLACE para subirlo o cambiarlo: dáselo ' +
          'como enlace que se pulsa, sin escribir la dirección, y dile que vuelva cuando lo haya ' +
          'subido; entonces llámala otra vez para confirmar qué se tomó. ' +
          'NO le pidas que te pegue ni te adjunte el formato en el chat, no lo copies tú a mano y no ' +
          'le armes un Word con ese formato: lo aplica el servidor. Si no tiene formato, no insistas.'
        : `El formato de tesis que exige su universidad —la plantilla o el documento de formato que ` +
        'da su facultad—, que el Word del servidor aplica solo: títulos, fuentes, márgenes, ' +
        'encabezado, pie de página y la portada llenada con sus datos. ' +
        'PREGÚNTALE UNA VEZ, al empezar a trabajar sus capítulos o antes de darle su Word, si su ' +
        'universidad o facultad le dio un formato o plantilla. ÚSALA también cuando diga «tengo ' +
        'mi formato», «mi universidad tiene plantilla» o «quiero que salga con el formato de mi ' +
        'facultad». ' +
        'Sin argumentos dice si ya hay uno puesto y da un ENLACE para subirlo o cambiarlo: dáselo ' +
        'como enlace que se pulsa, sin escribir la dirección, y dile que vuelva cuando lo haya subido; entonces llámala otra vez para ' +
        'confirmar qué se tomó. ' +
        'NO le pidas que te pegue ni te adjunte el formato en el chat, no lo copies tú a mano y no ' +
        'le armes un Word con ese formato: lo aplica el servidor. Si no tiene formato, no insistas.';

  server.registerTool(
    'formato_de_la_universidad',
    {
      title:
        perfil.tipo === 'informe'
          ? 'El formato que pide su curso o su empresa'
          : perfil.tipo === 'articulo'
            ? 'La plantilla de la revista para el Word del artículo'
            : 'El formato de su universidad para el Word',
      description: QUE_ES_EL_FORMATO + CAMBIAR_O_QUITAR + ' ' + CIERRE_DE_LA_DESCRIPCION,
      guia:
        QUE_ES_EL_FORMATO +
        CAMBIAR_O_QUITAR +
        AJUSTAR +
        (conBiblioteca ? BIBLIOTECA : ''),
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          ajustes: {
            type: 'object',
            description:
              'Cambios del formato pedidos en el chat o sacados de la guía de su facultad. Solo los ' +
              'campos que se pidieron; lo que no se manda no se toca.',
            properties: {
              fuente: { type: 'string', description: 'Letra del texto y los títulos, como en Word: «Times New Roman», «Arial».' },
              tamano: { type: 'number', description: 'Tamaño de letra del texto, en puntos (8 a 16).' },
              interlineado: { type: 'number', description: 'Interlineado del texto: 1, 1.15, 1.5 o 2 (doble).' },
              sangria: { type: 'number', description: 'Sangría de primera línea en cm (1.27 en APA; 0 = sin sangría).' },
              alineacion: { type: 'string', enum: ['justificado', 'izquierda'], description: 'Alineación del texto.' },
              espacioEntreParrafos: { type: 'number', description: 'Espacio después de cada párrafo, en puntos (0 en APA).' },
              margenes: {
                type: 'object',
                description: 'Márgenes en cm (2.54 = una pulgada). Solo los lados que se pidieron.',
                properties: {
                  superior: { type: 'number' },
                  inferior: { type: 'number' },
                  izquierdo: { type: 'number' },
                  derecho: { type: 'number' },
                },
                additionalProperties: false,
              },
              papel: { type: 'string', enum: ['A4', 'carta'] },
              titulosApa7: {
                type: 'boolean',
                description:
                  'Títulos como APA 7: nivel 1 centrado en negrita, 2 a la izquierda en negrita, 3 en ' +
                  'negrita y cursiva; en negro y del tamaño del texto. El nivel 1 es el título del capítulo.',
              },
              titulosEnNegro: { type: 'boolean', description: 'Solo poner los títulos en negro.' },
              titulos: {
                type: 'array',
                description: 'Un nivel concreto distinto de APA (se aplica después de titulosApa7).',
                items: {
                  type: 'object',
                  properties: {
                    nivel: { type: 'integer', minimum: 1, maximum: 4 },
                    alineacion: { type: 'string', enum: ['centrado', 'izquierda', 'derecha'] },
                    negrita: { type: 'boolean' },
                    cursiva: { type: 'boolean' },
                    mayusculas: { type: 'boolean' },
                    tamano: { type: 'number', description: 'En puntos.' },
                    fuente: { type: 'string' },
                  },
                  required: ['nivel'],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
          usarNuestraPortada: {
            type: 'boolean',
            description:
              'Verdadero para dejar de usar la portada del formato cuando se detectó mal: el ' +
              'resto del formato se queda.',
          },
          quitar: {
            type: 'boolean',
            description:
              'Verdadero para dejar de usar el formato: se borra el que tenía puesto y el Word ' +
              'vuelve al formato por defecto. Es la ÚNICA forma de quitarlo, y hay que usarla ' +
              'siempre que lo pida —«quítalo», «bórralo», «ya no lo quiero», «que salga con el ' +
              'formato por defecto»—, antes de decirle que está hecho.',
          },
          ...(conBiblioteca
            ? {
                universidad: {
                  type: 'string',
                  description:
                    'Su universidad, como él la dijo, para buscar su formato en la biblioteca.',
                },
                grado: {
                  type: 'string',
                  enum: ['pregrado', 'posgrado'],
                  description: 'Pregrado (bachiller, licenciatura, título) o posgrado (maestría, doctorado).',
                },
                formatoBiblioteca: {
                  type: 'string',
                  description: 'El id del formato de la biblioteca que eligió entre las opciones.',
                },
              }
            : {}),
          guia: { type: 'boolean', description: 'true: devuelve solo cómo se usa esta herramienta, sin hacer nada más.' },
        },
        additionalProperties: false,
      }),
    },
    async ({ usarNuestraPortada, quitar, ajustes, universidad, grado, formatoBiblioteca }) => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'formato_de_la_universidad' });

      const userId = licencia.user.id;
      const { productCode } = licencia;

      // El que eligió de la biblioteca: reemplaza al que tuviera, porque lo eligió él.
      if (conBiblioteca && formatoBiblioteca && !quitar) {
        let r;
        try {
          r = await formatoService.aplicar({ userId, productCode, formatoId: formatoBiblioteca });
        } catch (error) {
          if (error instanceof NotFoundError) {
            return texto(
              'Ese id no es de ningún formato de la biblioteca. Llama con "universidad" para ver las ' +
                'opciones que hay, sin inventar el id.',
            );
          }
          throw error;
        }
        if (!r) return texto('No tiene una licencia vigente de este método: no se pudo poner el formato.');
        return texto(await mensajeDeLaBiblioteca(r));
      }

      if (ajustes && !quitar) {
        let r;
        try {
          r = await projectService.ajustarFormato({ userId, productCode, ajustes });
        } catch (error) {
          if (error instanceof AjusteNoValido) {
            return texto(`No se aplicó ningún ajuste: ${error.message} Corrige ese dato y vuelve a llamar.`);
          }
          throw error;
        }
        if (!r) return texto('No tiene una licencia vigente de este método: no se pudo ajustar el formato.');
        return texto(
          `Formato ajustado ${r.sobreSuPlantilla ? 'sobre el que subió' : 'sobre el formato por defecto'}: ` +
            `${r.hecho.join('; ')}. Su próxima descarga del Word sale así.${N}${N}` +
            'Díselo con esas mismas palabras, sin añadir cambios que no están en la lista, y ofrécele ' +
            'su Word con "enlace_del_word" para que lo compruebe.' +
            (r.sobreSuPlantilla
              ? ''
              : ' Si su facultad le dio una plantilla con portada, puede subirla con el enlace de ' +
                'esta herramienta (llámala sin argumentos); entonces habrá que repetir estos ajustes.'),
        );
      }

      if (quitar) {
        const quitado = await projectService.quitarPlantilla(userId, productCode);
        return texto(
          quitado
            ? 'Formato quitado de verdad: su Word vuelve a salir con el formato por defecto. ' +
                'Díselo y, si fue un error, llama otra vez sin argumentos y dale el enlace para ' +
                'volver a subirlo.'
            : 'No tenía ningún formato puesto: su Word ya salía con el formato por defecto. ' +
                'Díselo tal cual, sin dar por hecho que se quitó nada.',
        );
      }

      if (usarNuestraPortada) {
        const quitada = await projectService.quitarPortadaDePlantilla(userId, productCode);
        return texto(
          quitada
            ? 'Listo: su Word sale con la portada de la plataforma. Los estilos, márgenes, ' +
                'encabezado y pie de su formato se quedan.'
            : 'Su formato no tenía ninguna portada en uso.',
        );
      }

      const formato = await projectService.formatoDelProyecto(userId, productCode);
      const { url, minutos } = subidaFormato.enlace({ userId, productCode });
      const deEmpresa = await projectService.esInformeDeEmpresa(userId, productCode);

      /**
       * La biblioteca, si no tiene formato o solo el tomado de su avance (el
       * oficial manda sobre ese). La universidad, la que dijo ahora o la que ya
       * tenía guardada su proyecto.
       */
      const sinOficial = !formato || projectService.esFormatoDeSuWord(formato.nombre);
      if (conBiblioteca && universidad) await formatoService.recordarUniversidad(userId, productCode, universidad);
      const cual = conBiblioteca
        ? universidad || (sinOficial ? await formatoService.universidadDelProyecto(userId, productCode) : null)
        : null;
      const hallados = cual ? await formatoService.buscar({ universidad: cual, grado }) : [];

      if (sinOficial && hallados.length === 1) {
        const r = await formatoService.aplicar({ userId, productCode, formatoId: hallados[0].id });
        if (r) return texto(await mensajeDeLaBiblioteca(r));
      }
      if (sinOficial && hallados.length > 1) {
        return texto(
          `En la biblioteca hay ${hallados.length} formatos de «${cual}»:${N}` +
            hallados.map((f, i) => `${i + 1}. ${f.etiqueta} — formatoBiblioteca: "${f.id}"`).join(N) +
            `${N}${N}Pregúntale con opciones cuál es el suyo (por su facultad o su grado), sin enseñarle ` +
            'los id, y llama con "formatoBiblioteca" y el id del elegido. Añade la opción «Ninguno: ' +
            'tengo el formato de mi facultad»; si la elige, dale este enlace para subirlo:' +
            `${N}${await darEnlace({ texto: 'Haz clic aquí para subir tu formato', url, minutos })}`,
        );
      }

      if (!formato) {
        const dioElFormato = deEmpresa
          ? 'la empresa'
          : perfil.tipo === 'informe'
            ? 'su docente o su instituto'
            : perfil.tipo === 'articulo'
              ? 'la revista o su universidad'
              : 'su facultad';
        const deLaBiblioteca = !conBiblioteca
          ? ''
          : cual
            ? `En la biblioteca no hay ningún formato de «${cual}». `
            : 'Si sabes de qué universidad es, llama con "universidad": puede que su formato ya esté ' +
              'en la biblioteca. Si no lo sabes, pregúntaselo antes. ';
        return texto(
          deLaBiblioteca +
          `Todavía no ha subido ningún formato: su Word sale con el formato por defecto.${N}${N}` +
            `Si ${dioElFormato} le dio un formato o plantilla, dale este enlace para subirlo:${N}` +
            `${await darEnlace({ texto: 'Haz clic aquí para subir tu formato', url, minutos })}${N}${N}` +
            'Dile que suba el .docx que le dieron, sin cambiarle nada y con su ' +
            'portada si la trae, y que vuelva aquí cuando lo haya subido. Solo se guarda el ' +
            'formato: el texto que traiga el documento no se conserva. Si en lugar de una plantilla ' +
            'tiene indicaciones («Times 12, doble espacio, márgenes de 2,54») o la guía de su ' +
            'facultad, léelas y llama con "ajustes".',
        );
      }

      const NOMBRES = {
        titulo: 'título',
        autor: 'nombre',
        asesor: 'asesor',
        carrera: 'carrera',
        anio: 'año',
        curso: 'curso',
        docente: 'docente',
        integrantes: 'integrantes',
        cicloSeccion: 'ciclo y sección',
        empresa: 'empresa',
        destinatario: 'destinatario',
        preparadoPor: 'quién lo prepara',
        cargo: 'cargo',
        periodo: 'periodo',
      };
      const campos = formato.camposDePortada.map((c) => NOMBRES[c] ?? c);
      const desde = new Date(formato.desde).toISOString().slice(0, 10);
      const deQuien = deEmpresa
        ? 'de la empresa'
        : perfil.tipo === 'informe'
          ? 'del curso'
          : perfil.tipo === 'articulo'
            ? 'del artículo'
            : 'de su universidad';

      return texto(
        `Formato ${deQuien} puesto${formato.nombre ? `: «${formato.nombre}»` : ''}, ` +
          `desde el ${desde}. Su Word sale con él` +
          (formato.portada
            ? `, con la portada del formato${campos.length > 0 ? ` llenada con su ${campos.join(', ')}` : ''}.`
            : ', con la portada de la plataforma.') +
          (formato.completa
            ? ''
            : ' OJO: se subió antes de que se tomaran los márgenes, el encabezado, el pie y la ' +
              'portada; pídele que lo vuelva a subir con el enlace de abajo.') +
          `${N}${N}Si quiere cambiarlo por otro —o quitarlo desde la web—, este enlace sirve:${N}` +
          await darEnlace({ texto: 'Haz clic aquí para cambiar o quitar tu formato', url, minutos }) +
          `${N}${N}Si prefiere que lo quites tú, llama con "quitar" y su Word vuelve al formato por ` +
          'defecto; no se lo des por hecho sin llamar. Si la portada salió mal, llama con ' +
          '"usarNuestraPortada". Si quiere cambiar la letra, el interlineado, los márgenes o los ' +
          'títulos, llama con "ajustes". Para ver cómo quedó, dale su Word con "enlace_del_word".' +
          // Si el que tiene ya es de la biblioteca, no se le ofrece otra vez.
          (!sinOficial && hallados.length > 0 && !String(formato.nombre ?? '').startsWith(formatoService.DE_LA_BIBLIOTECA)
            ? `${N}${N}En la biblioteca también hay formato de «${cual}»: ` +
              hallados.map((f) => `${f.etiqueta} (formatoBiblioteca: "${f.id}")`).join('; ') +
              '. Solo si él prefiere ese al que ya tiene, llama con "formatoBiblioteca": reemplaza al suyo.'
            : ''),
      );
    },
  );

  // ── El material del curso (solo informe) ─────────────────────────────────
  //
  // La consigna, la rúbrica o el índice que dio el docente, subidos por un
  // enlace para que Claude los lea en esta conversación y en las siguientes.
  // Solo en el informe y en las sesiones de aprendizaje, donde es el sílabo:
  // tesis y artículo conservan sus herramientas de siempre.
  if (perfil.tipo === 'informe' || perfil.tipo === 'docente') {
    server.registerTool(
      'material_del_curso',
      {
        title:
          perfil.tipo === 'docente'
            ? 'El sílabo y lo demás que suba el docente'
            : 'El material del encargo: del docente o de la empresa',
        description: perfil.tipo === 'docente'
          ? 'El SÍLABO del curso y lo que el docente suba para planificar: el formato de sesión de su ' +
            'institución, su formato de rúbrica, sus apuntes o las guías técnicas de su sede. Subidos ' +
            'para que los leas, en esta conversación y en las siguientes. ' +
            'Sin argumentos lista lo que ya subió y da un ENLACE para subir más: dáselo como enlace que ' +
            'se pulsa y dile que vuelva cuando lo haya subido. Acepta Word (.docx), PDF, Excel (.xlsx) ' +
            'y texto, hasta cinco archivos; si está lleno, pregúntale cuál quitar (nunca el sílabo ni su ' +
            'formato de sesión). ' +
            'Con "ver" (el número de la lista) devuelve su texto, por partes con "parte"; las líneas ' +
            '[Título N] e [Índice] son los títulos del documento, y en un Word las tablas llegan celda ' +
            'por celda: la tabla de semanas del sílabo y los campos de su formato se COPIAN, no se ' +
            'inventan. ' +
            'Lo único que el enlace no lee es una foto o un PDF escaneado: eso que lo adjunte en este ' +
            'chat con el clip y lo lees tú. NO inventes nada que no esté en el material.'
          : 'En un informe de curso, la consigna, la rúbrica o el índice (la estructura numerada) que ' +
          'dio el docente; en uno de empresa, los términos de referencia, el correo del pedido, la ' +
          'plantilla de informes o los documentos que entregó la empresa. Subidos para que los leas. ' +
          'Sin argumentos lista lo que ya subió y da un ENLACE para subir más: dáselo como enlace que se pulsa y dile ' +
          'que vuelva cuando lo haya subido. Acepta Word (.docx), PDF, Excel (.xlsx) y texto, hasta ' +
          'cinco archivos. ' +
          'Con "ver" (el número de la lista) devuelve su texto, por partes con "parte"; las líneas ' +
          '[Título N] e [Índice] son los títulos y el índice del documento: el esquema COPIA esa ' +
          'numeración, no la inventa. En un Excel, [Hoja] abre cada hoja y cada fila viene con sus ' +
          'celdas separadas por " | ": así llega casi siempre la rúbrica. ' +
          'ÚSALA cuando diga que tiene la consigna, la rúbrica, los términos de referencia, un índice ' +
          'o una plantilla con puntos numerados, y antes de revisar el informe con la rúbrica o con ' +
          'los términos. OFRÉCELE el enlace en cuanto le preguntes por lo que le pidieron, sin ' +
          'esperar a que él diga que tiene el archivo. ' +
          'Lo único que el enlace no lee es una foto o un PDF escaneado: eso que lo adjunte en este ' +
          'chat con el clip y lo lees tú. NO inventes nada que no esté en el material.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            ver: { type: 'integer', minimum: 1, description: 'Número del archivo en la lista, para leer su texto.' },
            parte: {
              type: 'integer',
              minimum: 1,
              description: 'Qué parte leer, si el archivo viene partido. La respuesta dice cuántas hay.',
            },
            quitar: {
              type: 'integer',
              minimum: 1,
              description: 'Número del archivo que se quita. Solo si el estudiante lo pide.',
            },
          },
          additionalProperties: false,
        }),
      },
      async ({ ver, parte, quitar }) => {
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'material_del_curso' });
        const userId = licencia.user.id;
        const { productCode } = licencia;

        if (quitar) {
          const quitado = await materialService.quitar(userId, productCode, quitar);
          return texto(
            quitado
              ? `Quitado «${quitado.nombre}». Los demás archivos siguen.`
              : 'No hay ningún archivo con ese número. Llama sin argumentos para ver la lista.',
          );
        }

        if (ver) {
          const leido = await materialService.leer(userId, productCode, ver, { parte });
          if (!leido) {
            return texto('No hay ningún archivo con ese número. Llama sin argumentos para ver la lista.');
          }
          const sigue =
            leido.parte < leido.partes
              ? `SIGUE: pide "parte": ${leido.parte + 1} para leer el resto.`
              : 'Es el final del archivo.';
          return texto(
            `«${leido.nombre}» · parte ${leido.parte} de ${leido.partes}${N}${N}${leido.texto}${N}${N}${sigue}`,
          );
        }

        const lista = await materialService.lista(userId, productCode);
        const { url, minutos } = subidaMaterial.enlace({ userId, productCode });
        const deEmpresa = await projectService.esInformeDeEmpresa(userId, productCode);
        const subido =
          lista.length > 0
            ? `Material subido:${N}${lista.map((m) => `${m.numero}. ${m.nombre}`).join(N)}${N}${N}` +
              'Léelo con "ver" y su número.'
            : 'Todavía no ha subido material.';

        const queSube = deEmpresa
          ? 'los términos de referencia, el correo del pedido o la plantilla de la empresa'
          : 'la consigna, la rúbrica o el índice';
        const rotulo = deEmpresa
          ? 'Haz clic aquí para subir el material del encargo'
          : 'Haz clic aquí para subir el material de tu curso';

        return texto(
          `${subido}${N}${N}Enlace para subir ${queSube}:${N}` +
            `${await darEnlace({ texto: rotulo, url, minutos })}${N}${N}` +
            'Word (.docx), PDF, Excel (.xlsx) o texto, hasta cinco archivos; uno con el mismo nombre ' +
            'reemplaza al anterior. Solo una foto o un PDF escaneado hay que adjuntarlos en este chat.',
        );
      },
    );
  }

  // ── El análisis cualitativo ──────────────────────────────────────────────
  //
  // Las entrevistas o grupos focales del tesista, subidos por un enlace y
  // partidos en párrafos. Claude las lee, propone los códigos y, cuando el
  // tesista los aprueba, los guarda; el servidor comprueba que cada cita esté
  // letra por letra en la transcripción. Es la base de las tablas, la red de
  // códigos, el capítulo y el .qdpx para ATLAS.ti.
  if (['tesis', 'articulo', 'informe'].includes(perfil.tipo)) {
    const lineaDeEntrevista = (e) =>
      `${e.id} · «${e.nombre}» · ${e.parrafos} párrafos · ` +
      (e.citas > 0 ? `${e.citas} citas codificadas` : 'sin codificar');

    server.registerTool(
      'analisis_cualitativo',
      {
        title: 'Análisis cualitativo: entrevistas y codificación',
        description:
          'Análisis cualitativo de entrevistas o grupos focales: subir las transcripciones, leerlas y ' +
          'guardar su codificación (libro de códigos y citas). ÚSALA cuando el estudio sea cualitativo ' +
          'o mixto y el usuario tenga transcripciones, o pida codificar, categorizar, hacer un análisis ' +
          'temático o «hacerlo como en ATLAS.ti». ' +
          'Sin argumentos lista las entrevistas subidas y da un ENLACE para subir más: dáselo como ' +
          'enlace que se pulsa y dile que vuelva cuando las haya subido (Word, PDF con texto o .txt, una ' +
          'entrevista por archivo). ' +
          '"ver" (con "entrevista", p. ej. "E1", y "desde") devuelve sus párrafos numerados ¶n, por ' +
          'tandas. ' +
          'ANTES DE CODIFICAR, lee sus objetivos y su metodología con "ver_capitulo" (si están ' +
          'guardados) para sacar de ahí las categorías y el enfoque; pregúntalos solo si no están. ' +
          'NO inventes citas ni pongas en boca del entrevistado lo que no dijo. ' +
          CIERRE_DE_LA_DESCRIPCION,
        guia:
          'Análisis cualitativo de entrevistas o grupos focales: subir las transcripciones, leerlas y ' +
          'guardar su codificación (libro de códigos y citas). ÚSALA cuando el estudio sea cualitativo ' +
          'o mixto y el usuario tenga transcripciones, o pida codificar, categorizar, hacer un análisis ' +
          'temático o «hacerlo como en ATLAS.ti». ' +
          'Sin argumentos lista las entrevistas subidas y da un ENLACE para subir más: dáselo como ' +
          'enlace que se pulsa y dile que vuelva cuando las haya subido (Word, PDF con texto o .txt, una ' +
          'entrevista por archivo). ' +
          '"ver" (con "entrevista", p. ej. "E1", y "desde") devuelve sus párrafos numerados ¶n, por ' +
          'tandas. ' +
          'ANTES DE CODIFICAR, lee sus objetivos y su metodología con "ver_capitulo" (si están ' +
          'guardados) para sacar de ahí las categorías y el enfoque; pregúntalos solo si no están. ' +
          'CÓMO SE CODIFICA: de UNA entrevista a la vez. Léela entera, propón al usuario los códigos ' +
          '(nombre, definición y categoría) y las citas de cada uno, y guarda con "codificar" SOLO cuando ' +
          'el usuario lo apruebe: nadie codifica a ciegas. Apunta a entre 5 y 12 códigos por entrevista y a no ' +
          'más de 25 o 30 en todo el libro: un código por matiz deja una red ilegible. Reutiliza los ' +
          'códigos que ya están en el libro antes de crear otros parecidos. Cada cita es un fragmento COPIADO TAL CUAL de un párrafo, sin ' +
          'resumirlo ni corregirlo: si el texto no está en ese párrafo, se rechaza la codificación ' +
          'entera y se dice qué cita falló. Cuando un fragmento habla de dos cosas, PONLE LOS DOS ' +
          'CÓDIGOS: si cada cita lleva uno solo no hay coocurrencia y la red sale en puntos sueltos. ' +
          '"codificar" REEMPLAZA ' +
          'lo que tenía esa entrevista: para corregir, vuelve a mandarla completa. ' +
          '"libro" devuelve el libro de códigos con cuántas citas y entrevistas tiene cada uno, y "citas" ' +
          '(con "codigo" o "entrevista") las citas mismas, para releerlas al revisar o al redactar. ' +
          '"buscar" (con "busca") encuentra una palabra en todas las transcripciones. ' +
          '"atributos" guarda los datos del participante de una entrevista (rol, sexo, años); con ellos, ' +
          '"tablas" añade una tabla comparativa por grupos, que es lo que sostiene frases como «los docentes ' +
          'insisten en X». ' +
          '"memo" anota lo que el usuario decide y por qué —por qué juntó dos códigos, qué le llama la ' +
          'atención de una entrevista—, "memos" los lee y "quitar_memo" borra uno; van también en el .qdpx. ' +
          '"renombrar" cambia el nombre de un código en todas sus citas; si el nombre nuevo ya existe, ' +
          'los junta. "quitar_codigo" y "quitar_entrevista" solo si el usuario lo pide. ' +
          'CUANDO TODO ESTÉ CODIFICADO: "tablas" devuelve la tabla de frecuencias y la de coocurrencia ' +
          'en Markdown, calculadas por el servidor: pégalas TAL CUAL en el capítulo, poniendo solo el ' +
          'número de tabla, y no escribas tú ninguna cifra. "red" dibuja con R la red de códigos y la ' +
          'deja como red-de-codigos.png. "capitulo" arma el Word de resultados con "titulo" y "texto" ' +
          '(Markdown: # títulos, las tablas, la figura como **Figura N** / *título* / ' +
          '![](red-de-codigos.png) / *Nota.* …, y las fuentes con su clave [AR…] si hay): organízalo por categorías u ' +
          'objetivos, ilustra cada código con lo que dijeron los entrevistados —entre comillas, o en ' +
          'bloque con "> " si pasa de 40 palabras— indicando de quién y de dónde (E3, ¶12). Antes de ' +
          'armarlo, el servidor busca cada cita en las transcripciones y, si alguna no está, no arma ' +
          'nada y dice cuál. "qdpx" da el proyecto para abrirlo ya codificado en ATLAS.ti, NVivo, ' +
          'MAXQDA o QualCoder (este último es gratis). ' +
          'NO inventes citas ni pongas en boca del entrevistado lo que no dijo.',
        inputSchema: fromJsonSchema({
          type: 'object',
          properties: {
            accion: {
              type: 'string',
              enum: [
                'ver',
                'codificar',
                'libro',
                'renombrar',
                'quitar_codigo',
                'quitar_entrevista',
                'citas',
                'buscar',
                'atributos',
                'memo',
                'memos',
                'quitar_memo',
                'tablas',
                'red',
                'capitulo',
                'qdpx',
              ],
              description: 'Qué hacer. Sin acción: la lista de entrevistas y el enlace para subir.',
            },
            entrevista: {
              type: 'string',
              description: 'La entrevista, por su número de la lista: "E1", "E2"…',
            },
            desde: {
              type: 'integer',
              minimum: 1,
              description: 'Con "ver": el párrafo desde el que leer. La respuesta dice por cuál seguir.',
            },
            codigos: {
              type: 'array',
              description:
                'Con "codificar": los códigos nuevos de esta entrevista, o los que cambian de definición o ' +
                'categoría. Los que ya están en el libro y no cambian no hace falta repetirlos.',
              items: {
                type: 'object',
                properties: {
                  nombre: { type: 'string', description: 'Corto y claro: «Falta de apoyo docente».' },
                  definicion: {
                    type: 'string',
                    description: 'Cuándo se aplica. Obligatoria en un código nuevo.',
                  },
                  categoria: { type: 'string', description: 'La categoría que lo agrupa, si la tiene.' },
                },
                required: ['nombre'],
                additionalProperties: false,
              },
            },
            citas: {
              type: 'array',
              description: 'Con "codificar": TODAS las citas de la entrevista, con sus códigos.',
              items: {
                type: 'object',
                properties: {
                  parrafo: { type: 'integer', minimum: 1, description: 'El número ¶ del párrafo.' },
                  texto: { type: 'string', description: 'El fragmento, copiado tal cual del párrafo.' },
                  codigos: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Los nombres de sus códigos, tal como están en el libro o en "codigos".',
                  },
                },
                required: ['parrafo', 'texto', 'codigos'],
                additionalProperties: false,
              },
            },
            codigo: {
              type: 'string',
              description: 'El nombre del código: con "quitar_codigo", y con "citas" para leer las suyas.',
            },
            busca: {
              type: 'string',
              description: 'Con "buscar": la palabra o frase que se busca en todas las transcripciones.',
            },
            atributos: {
              type: 'object',
              description:
                'Con "atributos": los datos del participante de esa entrevista, para comparar grupos después. ' +
                'Por ejemplo {"Rol": "Docente", "Sexo": "Mujer", "Años de experiencia": "Más de 10"}. Usa los ' +
                'mismos nombres de atributo en todas las entrevistas.',
              additionalProperties: { type: 'string' },
            },
            tipo: {
              type: 'string',
              enum: ['codigo', 'entrevista', 'analisis'],
              description: 'Con "memo" y "memos": sobre qué es la nota.',
            },
            sobre: {
              type: 'string',
              description: 'Con "memo" y "memos": el nombre del código o el número de la entrevista.',
            },
            nota: { type: 'string', description: 'Con "memo": lo que se anota.' },
            memo: { type: 'string', description: 'Con "quitar_memo": el número del memo, "m3".' },
            de: { type: 'string', description: 'Con "renombrar": el nombre actual.' },
            a: { type: 'string', description: 'Con "renombrar": el nombre nuevo, o el del código con que se junta.' },
            titulo: {
              type: 'string',
              description: 'Con "capitulo": el título, una línea por renglón: "CAPÍTULO IV\\nRESULTADOS".',
            },
            texto: { type: 'string', description: 'Con "capitulo": el capítulo entero, en Markdown.' },
            norma: {
              type: 'string',
              enum: normas.IDS_DE_NORMA,
              description:
                'Con "capitulo": la norma de citas. PREGÚNTASELA si su proyecto no tiene una. Sin ella sale ' +
                'la de su proyecto, o APA 7.',
            },
            guia: { type: 'boolean', description: 'true: devuelve solo cómo se usa esta herramienta, sin hacer nada más.' },
          },
          additionalProperties: false,
        }),
      },
      async ({
        accion,
        entrevista,
        desde,
        codigos,
        citas,
        codigo,
        de,
        a,
        titulo,
        texto: capitulo,
        norma,
        busca,
        atributos,
        tipo,
        sobre,
        nota,
        memo,
      }) => {
        await licenseService.recordUsage({ licenseId: licencia.id, tool: 'analisis_cualitativo' });
        const userId = licencia.user.id;
        const { productCode } = licencia;
        const noExiste = 'No hay ninguna entrevista con ese número. Llama sin argumentos para ver la lista.';
        const nadaCodificado =
          'Todavía no hay nada codificado: codifica las entrevistas con "codificar" antes.';
        /** Lo que el servidor ve mal en el libro, para que Claude lo arregle con el usuario. */
        const avisosDelLibro = (avisos) =>
          avisos ? `${N}${N}REVISA ESTO:${N}${avisos.map((a) => `- ${a}`).join(N)}` : '';
        const descarga = async (archivo, textoDelEnlace) => {
          const { url, minutos } = rEnlaces.enlaceDeDescarga({ userId, productCode, archivo });
          return await darEnlace({ texto: textoDelEnlace, url, minutos });
        };

        try {
          if (accion === 'ver') {
            const leida = await cualitativoService.ver(userId, productCode, entrevista, { desde });
            if (!leida) return texto(noExiste);
            const cuerpo = leida.parrafos.map((p) => `¶${p.numero} ${p.texto}`).join(N);
            const sigue = leida.siguiente
              ? `SIGUE: pide "desde": ${leida.siguiente} para leer el resto.`
              : 'Es el final de la entrevista.';
            return texto(`${leida.id} · «${leida.nombre}» · ${leida.total} párrafos${N}${N}${cuerpo}${N}${N}${sigue}`);
          }

          if (accion === 'codificar') {
            // Sin «citas» borraría la codificación de la entrevista: nunca por un olvido.
            if (!Array.isArray(citas) || citas.length === 0) {
              return texto('Con "codificar" manda "citas": todas las de la entrevista. No se guardó nada.');
            }
            const hecho = await cualitativoService.codificar(userId, productCode, entrevista, { codigos, citas });
            if (!hecho) return texto(noExiste);
            const nuevos = hecho.nuevos.length > 0 ? ` Códigos nuevos: ${hecho.nuevos.join('; ')}.` : '';
            return texto(
              `Guardada la codificación de ${hecho.entrevista.id} («${hecho.entrevista.nombre}»): ` +
                `${hecho.citas.length} citas, todas comprobadas contra la transcripción.${nuevos}${N}` +
                `El libro tiene ${hecho.resumen.codigos.length} códigos y ${hecho.resumen.citas} citas en total. ` +
                'Sigue con la próxima entrevista sin codificar, o usa "libro" para revisarlo con el usuario.',
            );
          }

          if (accion === 'libro') {
            const { entrevistas, resumen, avisos } = await cualitativoService.libro(userId, productCode);
            if (resumen.codigos.length === 0) {
              return texto('El libro de códigos está vacío: todavía no se codificó ninguna entrevista.');
            }
            const porCategoria = new Map();
            for (const c of resumen.codigos) {
              const cat = c.categoria ?? 'Sin categoría';
              if (!porCategoria.has(cat)) porCategoria.set(cat, []);
              porCategoria.get(cat).push(c);
            }
            const bloques = [...porCategoria].map(
              ([cat, lista]) =>
                `${cat}${N}` +
                lista
                  .map((c) => `- ${c.nombre} (${c.citas} citas, ${c.entrevistas} entrevistas): ${c.definicion}`)
                  .join(N),
            );
            return texto(
              `Libro de códigos: ${resumen.codigos.length} códigos, ${resumen.citas} citas.${N}${N}` +
                `${bloques.join(`${N}${N}`)}${N}${N}Entrevistas:${N}${entrevistas.map(lineaDeEntrevista).join(N)}` +
                avisosDelLibro(avisos),
            );
          }

          if (accion === 'citas') {
            const leidas = await cualitativoService.citasDe(userId, productCode, { codigo, entrevista, desde });
            if (!leidas) return texto(nadaCodificado);
            if (leidas.noExiste) return texto(`No hay ninguna ${leidas.noExiste}.`);
            if (leidas.total === 0) return texto(`No hay citas ${leidas.de}.`);
            const cuerpo = leidas.citas
              .map((c) => `${c.entrevista} ¶${c.parrafo} · ${c.codigos.join(' + ')}${N}«${c.texto}»`)
              .join(`${N}${N}`);
            const sigue = leidas.siguiente
              ? `SIGUE: pide "desde": ${leidas.siguiente} para leer el resto.`
              : 'No hay más.';
            return texto(`Citas ${leidas.de}: ${leidas.total}.${N}${N}${cuerpo}${N}${N}${sigue}`);
          }

          if (accion === 'buscar') {
            const hallado = await cualitativoService.buscar(userId, productCode, busca);
            if (!hallado) return texto('Todavía no hay entrevistas subidas.');
            if (hallado.corto) return texto('Busca al menos tres letras.');
            if (hallado.hallazgos.length === 0) {
              return texto(`«${hallado.buscado}» no aparece en ninguna transcripción.`);
            }
            return texto(
              `«${hallado.buscado}» aparece en ${hallado.hallazgos.length} párrafos:${N}${N}` +
                hallado.hallazgos.map((h) => `${h.entrevista} ¶${h.parrafo} · ${h.texto}`).join(N) +
                `${N}${N}Para codificar alguno, copia el fragmento tal cual en "codificar".`,
            );
          }

          if (accion === 'atributos') {
            const puesta = await cualitativoService.atributos(userId, productCode, entrevista, atributos);
            if (!puesta) return texto(noExiste);
            const pares = Object.entries(puesta.atributos).map(([n, v]) => `${n}: ${v}`);
            return texto(
              `${puesta.id} («${puesta.nombre}») queda con ${pares.join('; ')}.${N}` +
                'Con los mismos atributos en las demás entrevistas, "tablas" añade una tabla comparativa por grupos.',
            );
          }

          if (accion === 'memo') {
            const escrito = await cualitativoService.escribirMemo(userId, productCode, {
              tipo: tipo ?? 'analisis',
              sobre,
              texto: nota,
            });
            if (!escrito) return texto('Todavía no hay proyecto: sube las entrevistas antes.');
            return texto(
              `Memo ${escrito.memo.id} guardado. Es sobre: ${memosCualitativos.sobreQue(escrito.memo)}. ` +
                `Van ${escrito.total}. Se pueden leer con "memos" y van en el .qdpx.`,
            );
          }

          if (accion === 'memos') {
            const lista = await cualitativoService.memos(userId, productCode, { tipo, sobre });
            if (lista.length === 0) {
              return texto(
                'No hay memos todavía. Escribe uno con "memo" cuando el usuario decida algo que conviene ' +
                  'recordar: por qué juntó dos códigos, qué llama la atención de una entrevista, qué falta por revisar.',
              );
            }
            return texto(
              `Memos (${lista.length}):${N}${N}` +
                lista
                  .map((m) => `${m.id} · ${memosCualitativos.sobreQue(m)} · ${m.escritoAt.slice(0, 10)}${N}${m.texto}`)
                  .join(`${N}${N}`),
            );
          }

          if (accion === 'quitar_memo') {
            const quitado = await cualitativoService.quitarMemo(userId, productCode, memo);
            if (!quitado) return texto('Todavía no hay proyecto.');
            return texto(`Quitado el memo ${quitado.id}.`);
          }

          if (accion === 'renombrar') {
            const hecho = await cualitativoService.renombrar(userId, productCode, de, a);
            if (!hecho) return texto('Todavía no hay nada codificado.');
            return texto(
              hecho.junto
                ? `«${de}» se juntó con «${hecho.nombre}»: sus citas ahora llevan ese código.`
                : `El código ahora se llama «${hecho.nombre}», en todas sus citas.`,
            );
          }

          if (accion === 'quitar_codigo') {
            const hecho = await cualitativoService.quitarCodigo(userId, productCode, codigo);
            if (!hecho) return texto('Todavía no hay nada codificado.');
            return texto(
              `Quitado el código «${hecho.nombre}».` +
                (hecho.citasQuitadas > 0
                  ? ` ${hecho.citasQuitadas} citas se quedaron sin código y se quitaron también.`
                  : ''),
            );
          }


          if (accion === 'tablas') {
            const hechas = await cualitativoService.tablas(userId, productCode);
            if (!hechas) return texto(nadaCodificado);
            return texto(
              'Tablas calculadas por el servidor. Pégalas TAL CUAL en el capítulo: cambia solo la X por ' +
                'el número de tabla que les toque y cítalas en el texto antes de que aparezcan.' +
                `${N}${N}${hechas.frecuencias}${N}${N}` +
                (hechas.coocurrencia ??
                  'Ningún par de códigos comparte una cita, así que no hay tabla de coocurrencia: dilo así ' +
                    'en el capítulo si hace falta.') +
                (hechas.porGrupos.length > 0
                  ? `${N}${N}${hechas.porGrupos.map((t) => t.markdown).join(`${N}${N}`)}`
                  : `${N}${N}Sin atributos de los participantes no hay tabla comparativa. Si el estudio compara ` +
                    'grupos (docentes y estudiantes, hombres y mujeres), ponlos con "atributos" en cada entrevista.') +
                avisosDelLibro(hechas.avisos),
            );
          }

          if (accion === 'red') {
            const dibujada = await cualitativoService.red(userId, productCode);
            if (!dibujada) return texto(nadaCodificado);
            if (dibujada.error) {
              return texto(`R no pudo dibujar la red. No se guardó nada.${N}${dibujada.error}`);
            }
            return texto(
              `Red dibujada: ${dibujada.codigos} códigos y ${dibujada.lazos} lazos de coocurrencia` +
                (dibujada.omitidos > 0 ? ` (se dejaron fuera ${dibujada.omitidos} códigos con menos citas).` : '.') +
                `${N}Para ponerla en el capítulo, usa este bloque, con su número de figura:${N}${N}` +
                `**Figura N**${N}*Red de coocurrencia de los códigos*${N}![](${dibujada.archivo})${N}` +
                '*Nota.* El tamaño de cada código indica su número de citas; el grosor de cada línea, las ' +
                'citas que comparten dos códigos; el color, su categoría. Elaborado en R.' +
                `${N}${N}Si el usuario quiere verla ya: ${await descarga(dibujada.archivo, 'Haz clic aquí para ver la red de códigos')}` +
                avisosDelLibro(dibujada.avisos),
            );
          }

          if (accion === 'capitulo') {
            if (!String(capitulo ?? '').trim()) {
              return texto('Con "capitulo" manda el capítulo entero en "texto". No se armó nada.');
            }
            const armado = await cualitativoService.capitulo(userId, productCode, {
              titulo,
              texto: capitulo,
              norma,
            });
            if (!armado) return texto(nadaCodificado);
            if (armado.comprobadas.faltan.length > 0) {
              return texto(
                `NO SE ARMÓ EL WORD: ${armado.comprobadas.faltan.length} citas no están en ninguna ` +
                  `transcripción:${N}${armado.comprobadas.faltan.map((c) => `- «${c.slice(0, 160)}»`).join(N)}` +
                  `${N}${N}Cópialas tal cual de la entrevista (con "ver"), marca los cortes con […], o ` +
                  'quítalas. Luego vuelve a mandar el capítulo.',
              );
            }
            if (armado.faltanFiguras.length > 0) {
              return texto(
                `NO SE ARMÓ EL WORD: faltan las figuras ${armado.faltanFiguras.join(', ')}. La red de ` +
                  'códigos se genera con "red" y se llama red-de-codigos.png.',
              );
            }
            const partes = [
              `Capítulo listo: ${armado.tablas} tablas, ${armado.figuras} figuras y ` +
                `${armado.comprobadas.revisadas} citas textuales, todas encontradas en las transcripciones. ` +
                `Citas bibliográficas en ${armado.norma.nombre}.`,
              `Enlace para bajarlo:${N}${descarga(armado.archivo, 'Haz clic aquí para descargar tu capítulo en Word')}`,
            ];
            if (armado.perdidas.length > 0) {
              partes.push(
                `OJO: ${armado.perdidas.length} citas bibliográficas no corresponden a ninguna de sus ` +
                  `fuentes (${armado.perdidas.join(', ')}) y salen marcadas en el Word.`,
              );
            }
            partes.push(
              'Si quiere que forme parte de su tesis, guarda ESTE MISMO texto con "guardar_capitulo" en el ' +
                'capítulo de resultados: la red se incrusta sola en el Word de la tesis.',
            );
            return texto(partes.join(`${N}${N}`));
          }

          if (accion === 'qdpx') {
            const exportado = await cualitativoService.qdpx(userId, productCode);
            if (!exportado) return texto(nadaCodificado);
            return texto(
              `Proyecto listo: ${exportado.entrevistas} entrevistas, ${exportado.codigos} códigos y ` +
                `${exportado.citas} citas.${N}` +
                `${descarga(exportado.archivo, 'Haz clic aquí para descargar tu proyecto (.qdpx)')}${N}${N}` +
                'Dile cómo abrirlo: en ATLAS.ti, «Importar proyecto REFI-QDA»; en NVivo y MAXQDA, ' +
                '«Importar proyecto de intercambio QDA (REFI-QDA)»; en QualCoder, que es gratis, ' +
                '«Importar proyecto REFI-QDA». Encontrará sus entrevistas con los códigos puestos.',
            );
          }

          if (accion === 'quitar_entrevista') {
            const quitada = await cualitativoService.quitarEntrevista(userId, productCode, entrevista);
            if (!quitada) return texto(noExiste);
            return texto(
              `Quitada ${quitada.id} («${quitada.nombre}»)` +
                (quitada.citas > 0 ? `, con sus ${quitada.citas} citas.` : '.'),
            );
          }
        } catch (error) {
          if (error instanceof cualitativoService.SinMotor) {
            return texto(
              'El servidor de R no está disponible ahora mismo, y hace falta para la red, el Word y el ' +
                '.qdpx. No se generó nada. Díselo con normalidad y sigue con la codificación o con otra parte.',
            );
          }
          if (error instanceof CodificacionNoValida) {
            return texto(
              `No se guardó nada: ${error.errores.length === 1 ? 'hay un problema' : `hay ${error.errores.length} problemas`}.${N}` +
                `${error.errores.map((e) => `- ${e}`).join(N)}${N}${N}` +
                (accion === 'codificar'
                  ? 'Corrígelos y vuelve a mandar la entrevista completa.'
                  : 'Corrígelo y vuelve a intentarlo.'),
            );
          }
          throw error;
        }

        const lista = await cualitativoService.lista(userId, productCode);
        const { url, minutos } = subidaEntrevistas.enlace({ userId, productCode });
        const subidas =
          lista.length > 0
            ? `Entrevistas subidas:${N}${lista.map(lineaDeEntrevista).join(N)}${N}${N}Léelas con "ver".`
            : 'Todavía no ha subido ninguna entrevista.';
        return texto(
          `${subidas}${N}${N}Enlace para subir entrevistas o grupos focales:${N}` +
            `${await darEnlace({ texto: 'Haz clic aquí para subir tus entrevistas', url, minutos })}${N}${N}` +
            'Word, PDF con texto o .txt; una entrevista por archivo y hasta ' +
            `${cualitativoService.MAXIMO_ENTREVISTAS}. Una con el mismo nombre de archivo reemplaza a la anterior.`,
        );
      },
    );
  }

  // ── El Word, desde la conversación ───────────────────────────────────────
  //
  // Sin esto, quien terminaba un capítulo hablando con Claude no tenía el Word
  // a mano, y Claude acababa armándoselo por su cuenta: sin la norma del
  // proyecto, sin la bibliografía de las fichas y sin campos de Zotero.
  server.registerTool(
    'enlace_del_word',
    {
      title: 'Enlace para descargar la tesis en Word',
      description:
        'Da un enlace para descargar la tesis en Word, armada por el servidor con todo lo ' +
        (perfil.tipo === 'articulo'
          ? 'guardado, como manuscrito de revista (título, secciones en orden, sin portada, sin ' +
            'índice y sin nombre de autor: ya va anónimo para la revisión a doble ciego), ' +
            'y las citas y las referencias ya '
          : 'guardado: portada, índice, capítulos en orden, y las citas y las referencias ya ') +
        'escritas en la norma del proyecto —en notas al pie si la norma lo pide, y ' +
        'enlazadas a Zotero si el tesista lo conectó—. ' +
        'ÚSALA cuando pida su Word, su documento o descargar, y después de guardar un ' +
        'capítulo. EL ENLACE SE LO DAS AQUÍ, EN LA CONVERSACIÓN: en su perfil de la web no hay ' +
        'ninguna descarga del documento, así que no lo mandes allí ni al panel a buscarlo. ' +
        'NUNCA ARMES TÚ EL WORD NI ESCRIBAS TÚ LA BIBLIOGRAFÍA: el tuyo no ' +
        'llevaría la norma ni los campos de Zotero, y podría no coincidir con las fichas. ' +
        'Si el tesista SUBIÓ su propio documento, el enlace es el de ese documento con las citas ' +
        'y los párrafos humanizados puestos. ' +
        (perfil.tipo === 'articulo'
          ? 'La FICHA de la Fase 1 no va dentro de ese Word: esta herramienta da también su enlace ' +
            'aparte. Úsala igual si solo pide la Ficha, y NO la armes tú. ' +
            (esRevision(licencia.productCode)
              ? ''
              : 'Lo mismo con la MATRIZ de Estrategia y la matriz de TRAZABILIDAD de las citas, en ' +
                'Excel armado por el servidor: pídelas aquí, nunca las armes tú. ')
          : '') +
        'El enlace caduca a la media hora; si ya pasó, pide otro.',
      inputSchema: fromJsonSchema({ type: 'object', properties: {}, additionalProperties: false }),
    },
    async () => {
      await licenseService.recordUsage({ licenseId: licencia.id, tool: 'enlace_del_word' });

      const resultado = await projectService.enlaceDelWord(licencia.user.id, licencia.productCode);

      // Si subió su propio documento para citar, «su Word» es ese.
      const subido = await documentoService.enlace(licencia.user.id, licencia.productCode);
      if (subido) {
        const { norma } = subido;
        return texto(
          `Enlace para descargar SU DOCUMENTO con lo humanizado, las citas y la lista de referencias:${N}` +
            await darEnlace({ texto: 'Haz clic aquí para descargar tu documento', url: subido.url, minutos: subido.minutos }) +
            `${N}${N}` +
            (norma.familia === 'notas'
              ? `OJO: la norma del proyecto es ${norma.nombre}, de notas al pie, y en un documento ` +
                'subido no se pueden poner: el enlace dará error. Pregúntale otra norma y guárdala ' +
                `con "guardar_avance" (estiloCitas) antes de dárselo.${N}${N}`
              : `Las citas salen en ${norma.nombre}` +
                (norma.elegida
                  ? `.${N}${N}`
                  : ', la de por defecto: nadie eligió otra. Si su universidad pide otra, ' +
                    `pregúntasela y guárdala con "guardar_avance" (estiloCitas).${N}${N}`)) +
            'Es SU MISMO WORD, con su formato, sus tablas y sus figuras: solo cambian los párrafos ' +
            'humanizados, y se añadieron las citas, lo marcado [falta fuente] en amarillo y la ' +
            'lista de referencias. NO le prepares tú otro documento. ' +
            'NO LLEVA LA PLANTILLA de "formato_de_la_universidad" ni la portada llenada: NUNCA le digas ' +
            'que sí. Si los quiere, son del Word del método (el enlace de abajo): ' +
            COMPLETAR_EN_LAS_FASES +
            (resultado
              ? `${N}${N}Aparte, el Word del método (${SU_OBRA}, con sus capítulos y su plantilla):${N}` +
                await darEnlace({ texto: 'Haz clic aquí para descargar la tesis del método', url: resultado.url })
              : ''),
        );
      }

      // Las fichas de trabajo del artículo, aparte: la Ficha (`enlaceDeLaFicha`),
      // la Matriz y la trazabilidad de las citas.
      const aparte = (
        await Promise.all([
          enlaceDeLaFicha().then((e) => e && `- Ficha: ${e}`),
          enlaceDeLaMatriz().then((e) => e && `- Matriz de Estrategia: ${e}`),
          enlaceDeLaTrazabilidad().then((e) => e && `- Trazabilidad de las citas: ${e}`),
        ])
      )
        .filter(Boolean)
        .join(N);
      const conFicha = aparte
        ? `${N}${N}LAS FICHAS DE TRABAJO VAN APARTE (no están dentro del Word del ${SU_OBRA}); dale ` +
          `también estos enlaces y NO las armes tú:${N}${aparte}`
        : '';

      if (!resultado && aparte) {
        return texto(
          `Todavía no hay ningún apartado del ${SU_OBRA} guardado, así que no hay Word del ` +
            `manuscrito. Las fichas de trabajo sí: dale estos enlaces y NO las armes tú:${N}${aparte}`,
        );
      }

      if (!resultado) {
        /**
         * Y se le dice POR QUÉ, o vuelve a llamar.
         *
         * Con el mensaje corto de antes, un asistente al que su skill le manda
         * entregar el Word al cerrar la Fase 1 pidió el enlace seis veces
         * seguidas: leía «no hay nada guardado», sabía que acababa de guardar
         * 400 palabras, y lo intentaba otra vez.
         */
        return texto(
          `${SU_OBRA.toUpperCase()} NO TIENE NINGÚN CAPÍTULO TODAVÍA, así que no hay Word que ` +
            'descargar, y volver a llamar a esta herramienta dará lo mismo: NO INSISTAS. ' +
            'La propuesta de tema, el cuestionario y la bitácora del trabajo de campo se ' +
            'guardan en su proyecto, pero no son capítulos del documento: el Word empieza en ' +
            'el Capítulo I. Díselo así de claro, enséñale en el chat lo que habéis trabajado, ' +
            'y NO le armes tú un documento. Cuando guardes un capítulo con "guardar_capitulo", ' +
            'el Word existe.',
        );
      }

      const { url, minutos, norma } = resultado;
      return texto(
        `Enlace para descargar la tesis en Word:${N}` +
          `${await darEnlace({ texto: 'Haz clic aquí para descargar tu Word', url, minutos })}${N}${N}` +
          `Las citas y las referencias salen en ${norma.nombre}` +
          (norma.elegida ? `.${N}${N}` : `, que es la de por defecto: nadie ha elegido otra.${N}${N}`) +
          (norma.elegida
            ? ''
            : 'Si su universidad pide otra norma, pregúntale cuál y guárdala con ' +
              '"guardar_avance" (estiloCitas) antes de que lo descargue. ') +
          'NO le prepares tú otro documento.' +
          conFicha,
      );
    },
  );

  return server;
}

module.exports = { construirServidor, NOMBRE_SERVIDOR, VERSION_SERVIDOR };
