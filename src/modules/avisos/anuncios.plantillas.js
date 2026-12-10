'use strict';

const { layout, escapar, appUrl } = require('../../lib/emailTemplates');

/**
 * El banco de anuncios del Método: correos a quien se registró y nunca compró.
 *
 * No son siempre iguales a propósito. Hay ocho informativos (cada uno cuenta
 * UNA cosa que hace el Método) y cuatro ofertas con distinta redacción; una
 * persona recibe como mucho doce, uno al mes, y nunca el mismo dos veces (ver
 * `anuncios.service.js`, que elige cuál toca).
 *
 * Reglas de la Ley 28493 (correo comercial no solicitado): el asunto empieza
 * con «PUBLICIDAD» y el pie trae la baja en un clic. Sin eso, además, Gmail
 * manda al spam también los correos de compra, que salen del mismo remitente.
 *
 * Todo lo que se afirma aquí es algo que el Método hace hoy. Antes de añadir
 * un texto, comprobarlo: un anuncio que promete de más trae reclamos.
 */

const P = 'margin:0 0 18px;font-size:15px;line-height:1.6';
const CAJA =
  'margin:0 0 22px;padding:14px 16px;background:#eef3ff;border-radius:10px;' +
  'font-size:14.5px;line-height:1.6;color:#1a3a8a';
const BOTON =
  'display:inline-block;padding:11px 20px;background:#1a56db;color:#ffffff;' +
  'border-radius:9px;text-decoration:none;font-weight:600';
const CITA =
  'margin:0 0 22px;padding:12px 16px;border-left:4px solid #1a56db;background:#f6f8fc;' +
  'font-size:15px;line-height:1.6;font-style:italic;color:#1a2233';

/** Los enlaces llevan su marca para ver en el embudo qué correo trajo la compra. */
function conMarca(url, pieza) {
  const separador = url.includes('?') ? '&' : '?';
  return `${url}${separador}utm_source=correo&utm_medium=anuncio&utm_campaign=metodo&utm_content=${pieza}`;
}

function soles(monto) {
  return `S/${Number(monto).toLocaleString('es-PE', { maximumFractionDigits: 2 })}`;
}

function pieDeBaja(baja) {
  return `<p style="margin:22px 0 0;font-size:12.5px;line-height:1.6;color:#8b95a6">
    Te escribimos porque creaste tu cuenta en Acosta Research. Si no quieres recibir más
    novedades, <a href="${baja}" style="color:#8b95a6;text-decoration:underline">date de baja aquí</a>.</p>`;
}

/**
 * La imagen de arriba del correo (solo las ofertas). Está en la web
 * (`acostaresearch-frontend/public/correos/`), no adjunta: el correo pesa poco y
 * se puede cambiar sin tocar esto. Lleva texto alternativo porque Outlook y
 * algunos Gmail no la enseñan hasta que la persona lo permite, y el correo
 * dice lo mismo en texto.
 */
function bloqueDeImagen(imagen, href) {
  const img =
    `<img src="${imagen.src}" alt="${escapar(imagen.alt)}" width="600" ` +
    'style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:12px">';
  return `<p style="margin:0 0 22px">${href ? `<a href="${href}">${img}</a>` : img}</p>`;
}

function armar({ pieza, asunto, titulo, preheader, imagen, parrafos, cita, caja, accion, whatsapp, baja }) {
  const texto = [
    ...parrafos,
    cita ? `«${cita.texto}» — ${cita.firma}` : null,
    caja ? `→ ${caja}` : null,
    accion ? `${accion.texto}: ${accion.href}` : null,
    whatsapp ? `¿Dudas? Escríbeme por WhatsApp: ${whatsapp.href}` : null,
    'Benicio Acosta · Acosta | IA & Research',
    '',
    `No quiero más novedades: ${baja}`,
  ].filter((linea) => linea !== null);

  const html = [
    imagen ? bloqueDeImagen(imagen, accion?.href) : '',
    ...parrafos.map((p) => `<p style="${P}">${escapar(p)}</p>`),
    cita
      ? `<p style="${CITA}">«${escapar(cita.texto)}»<br><span style="font-style:normal;font-size:13.5px;color:#5b6577">— ${escapar(cita.firma)}</span></p>`
      : '',
    caja ? `<p style="${CAJA}">${escapar(caja)}</p>` : '',
    accion
      ? `<p style="margin:0 0 14px;font-size:14px"><a href="${accion.href}" style="${BOTON}">${escapar(accion.texto)}</a></p>`
      : '',
    whatsapp
      ? `<p style="${P}">¿Se te complica o tienes dudas? Escríbeme por <a href="${whatsapp.href}" style="color:#1a56db">WhatsApp${whatsapp.numero ? ` (${escapar(whatsapp.numero)})` : ''}</a> y te ayudo.</p>`
      : '',
    `<p style="${P}">Benicio Acosta<br><span style="color:#5b6577">Acosta | IA &amp; Research</span></p>`,
    pieDeBaja(baja),
  ].join('\n');

  return {
    pieza,
    subject: `PUBLICIDAD · ${asunto}`,
    text: texto.join('\n\n'),
    html: layout(escapar(titulo), html, { preheader: escapar(preheader) }),
  };
}

const planes = (pieza) => conMarca(`${appUrl()}/planes`, pieza);

// ── Informativos: uno por cosa que hace el Método ───────────────────────────

const INFORMATIVOS = [
  {
    pieza: 'tema',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'tema',
        asunto: `${firstName}, tu tema de tesis en una tarde`,
        titulo: 'Tu tema de tesis, en una tarde',
        preheader: 'Temas con fuentes reales, listos para tu asesor.',
        parrafos: [
          `Hola ${firstName}:`,
          'El primer tropiezo de casi todos es el tema: muy amplio, sin fuentes, o el asesor lo rechaza.',
          'En el Método lo resuelves conversando con la IA: eliges un área de tu carrera, te propone temas con fuentes reales (Scopus, ALICIA, SciELO) y lo delimitas: dónde, con quién y en qué tiempo.',
        ],
        caja: 'Terminas con el tema y la delimitación en un Word, listo para enseñárselo a tu asesor.',
        accion: { href: planes('tema'), texto: 'Ver cómo funciona el Método' },
        baja,
      }),
  },
  {
    pieza: 'resena',
    necesitaResena: true,
    armar: ({ firstName, resena, baja }) =>
      armar({
        pieza: 'resena',
        asunto: `Lo que cuenta ${resena.nombre} del Método`,
        titulo: 'Lo que cuentan otros tesistas',
        preheader: `${resena.nombre} usó el Método para su trabajo.`,
        parrafos: [`Hola ${firstName}:`, 'Te comparto lo que escribió un tesista después de usar el Método:'],
        cita: { texto: resena.comentario, firma: resena.oficio ? `${resena.nombre}, ${resena.oficio}` : resena.nombre },
        caja: 'Citas reales, el Word armado y el Humanizador incluido: eso es lo que más valoran.',
        accion: { href: planes('resena'), texto: 'Empezar mi tesis' },
        baja,
      }),
  },
  {
    pieza: 'citas',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'citas',
        asunto: 'Citas que existen de verdad (y tu asesor puede comprobar)',
        titulo: 'Citas reales, no inventadas',
        preheader: 'Cada fuente se busca y se comprueba antes de citarla.',
        parrafos: [
          `Hola ${firstName}:`,
          'Un chat de IA suelto inventa autores y años que no existen. Tu asesor lo nota en dos minutos.',
          'En el Método cada fuente se busca en bases reales y se guarda con sus datos comprobados antes de citarla. Las referencias salen en APA 7 o en el formato de tu universidad.',
        ],
        caja: 'Si ya tienes tus fuentes en Zotero o Mendeley, también las puedes traer.',
        accion: { href: planes('citas'), texto: 'Ver qué incluye el Método' },
        baja,
      }),
  },
  {
    pieza: 'humanizador',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'humanizador',
        asunto: '¿Miedo a que Turnitin marque tu tesis como IA?',
        titulo: 'El Humanizador va incluido',
        preheader: 'Escribe con ayuda y entrega con tu voz.',
        parrafos: [
          `Hola ${firstName}:`,
          'Muchas universidades ya miran el porcentaje de IA en Turnitin. Es la preocupación número uno de los tesistas que nos escriben.',
          'El Método de Tesis trae el Humanizador incluido: reescribe lo que suena a máquina para que tu trabajo se lea con tu propia voz.',
        ],
        accion: { href: planes('humanizador'), texto: 'Ver el Método con Humanizador' },
        baja,
      }),
  },
  {
    pieza: 'formato',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'formato',
        asunto: 'Tu Word con el formato de tu universidad, sin pelearte con márgenes',
        titulo: 'El Word sale con el formato de tu universidad',
        preheader: 'Portada, índice, tablas y referencias, ya armados.',
        parrafos: [
          `Hola ${firstName}:`,
          'Pasar la tesis al formato de la universidad se come días: portada, márgenes, índice, numeración de tablas.',
          'Con el Método subes la plantilla o el esquema de tu facultad una vez, y el Word sale con su portada, su orden de capítulos y sus márgenes.',
        ],
        accion: { href: planes('formato'), texto: 'Ver cómo funciona' },
        baja,
      }),
  },
  {
    pieza: 'datos',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'datos',
        asunto: '¿Te asusta la parte estadística de la tesis?',
        titulo: 'El análisis de datos, paso a paso',
        preheader: 'Qué prueba usar y cómo redactarla, con tus propios datos.',
        parrafos: [
          `Hola ${firstName}:`,
          'Los resultados son donde más tesistas se traban: qué prueba usar, cómo leer la tabla, cómo redactarlo.',
          'En el Método trabajas tus datos conversando: te dice qué prueba corresponde, la corre en R y te ayuda a redactar la interpretación.',
        ],
        accion: { href: planes('datos'), texto: 'Ver qué incluye el Método' },
        baja,
      }),
  },
  {
    pieza: 'guardado',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'guardado',
        asunto: 'Tu tesis por fases, sin perder lo avanzado',
        titulo: 'Avanzas por fases y nada se pierde',
        preheader: 'Retomas donde lo dejaste, aunque pasen semanas.',
        parrafos: [
          `Hola ${firstName}:`,
          'Entre exámenes y trabajo, la tesis se para. Y al volver ya no recuerdas qué habías decidido.',
          'El Método va por fases, desde el tema hasta la sustentación, y guarda todo en tu cuenta. Vuelves cuando puedes, dices «continuar» y sigues donde te quedaste. Funciona en Claude, ChatGPT y Grok.',
        ],
        accion: { href: planes('guardado'), texto: 'Ver las fases del Método' },
        baja,
      }),
  },
  {
    pieza: 'sustentacion',
    armar: ({ firstName, baja }) =>
      armar({
        pieza: 'sustentacion',
        asunto: 'Hasta la sustentación: diapositivas y preguntas del jurado',
        titulo: 'Te acompaña hasta la sustentación',
        preheader: 'La PPT, el guion y las preguntas que te pueden hacer.',
        parrafos: [
          `Hola ${firstName}:`,
          'Terminar de escribir no es el final: falta sustentar.',
          'Con el Método, a partir de tu propio trabajo, armas la presentación, el guion de lo que vas a decir y las preguntas que probablemente te haga el jurado, con sus respuestas.',
        ],
        accion: { href: planes('sustentacion'), texto: 'Ver el Método completo' },
        baja,
      }),
  },
];

// ── Ofertas: la misma oferta con otra redacción cada vez ─────────────────────

function ofertaComun(pieza, { oferta, whatsapp }) {
  return {
    imagen: {
      src: `${appUrl()}/correos/${pieza}.jpg`,
      alt: oferta.normal
        ? `Método de Tesis a ${soles(oferta.precio)}, antes ${soles(oferta.normal)}`
        : `Método de Tesis a ${soles(oferta.precio)}`,
    },
    accion: { href: conMarca(oferta.url ?? whatsapp?.href ?? `${appUrl()}/planes`, pieza), texto: `Quiero el Método a ${soles(oferta.precio)}` },
    whatsapp,
  };
}

/** «S/110 en lugar de S/159», o solo «S/110» si no se sabe el precio normal. */
function precios(oferta) {
  return oferta.normal ? `${soles(oferta.precio)} en lugar de ${soles(oferta.normal)}` : soles(oferta.precio);
}

const aviso = (email) => `Compra con el mismo correo de tu cuenta (${email}) y el acceso te llega solo.`;

const OFERTAS = [
  {
    pieza: 'oferta-1',
    armar: ({ firstName, email, baja, ...datos }) =>
      armar({
        pieza: 'oferta-1',
        asunto: `${firstName}, el Método de Tesis a ${soles(datos.oferta.precio)}`,
        titulo: `El Método a ${soles(datos.oferta.precio)}`,
        preheader: 'Una oferta solo para quienes ya tienen cuenta.',
        parrafos: [
          `Hola ${firstName}:`,
          'Creaste tu cuenta pero aún no empiezas tu tesis con el Método.',
          `Te lo dejo a ${precios(datos.oferta)}: todas las fases de la tesis, con citas reales, el Word armado y el Humanizador incluido.`,
        ],
        caja: aviso(email),
        ...ofertaComun('oferta-1', datos),
        baja,
      }),
  },
  {
    pieza: 'oferta-2',
    armar: ({ firstName, email, baja, ...datos }) =>
      armar({
        pieza: 'oferta-2',
        asunto: `¿Y si este mes empiezas tu tesis? ${soles(datos.oferta.precio)}`,
        titulo: 'Este mes puede ser el de tu tesis',
        preheader: `El Método completo a ${soles(datos.oferta.precio)}.`,
        parrafos: [
          `Hola ${firstName}:`,
          'La tesis no avanza sola, y cada mes que pasa se hace más cuesta arriba.',
          `Si quieres empezar ya, tienes el Método a ${precios(datos.oferta)}, con todo incluido: del tema a la sustentación.`,
        ],
        caja: aviso(email),
        ...ofertaComun('oferta-2', datos),
        baja,
      }),
  },
  {
    pieza: 'oferta-3',
    armar: ({ firstName, email, baja, ...datos }) =>
      armar({
        pieza: 'oferta-3',
        asunto: `${soles(datos.oferta.precio)}: tu tesis con método, no a ciegas`,
        titulo: 'Tu tesis con método',
        preheader: 'Fases claras, fuentes reales y tu avance guardado.',
        parrafos: [
          `Hola ${firstName}:`,
          'Escribir la tesis con un chat suelto es ir a ciegas: no sabes qué falta, y las citas no siempre existen.',
          `El Método te lleva fase por fase, con fuentes comprobadas y todo guardado en tu cuenta. Para ti, ${precios(datos.oferta)}.`,
        ],
        caja: aviso(email),
        ...ofertaComun('oferta-3', datos),
        baja,
      }),
  },
  {
    pieza: 'oferta-4',
    armar: ({ firstName, email, baja, ...datos }) =>
      armar({
        pieza: 'oferta-4',
        asunto: `${firstName}, sigue en pie: el Método a ${soles(datos.oferta.precio)}`,
        titulo: 'La oferta sigue en pie',
        preheader: 'Por si este es tu momento.',
        parrafos: [
          `Hola ${firstName}:`,
          'Sé que la tesis compite con el trabajo, los cursos y todo lo demás.',
          `Cuando decidas empezar, el Método sigue a ${precios(datos.oferta)} para ti, con el Humanizador incluido.`,
        ],
        caja: aviso(email),
        ...ofertaComun('oferta-4', datos),
        baja,
      }),
  },
];

module.exports = { INFORMATIVOS, OFERTAS, conMarca };
