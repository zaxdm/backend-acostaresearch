'use strict';

const env = require('../config/env');

/**
 * Marco de todos los correos.
 *
 * Se escribe con tablas y estilos en línea porque los clientes de correo no
 * son navegadores: Outlook ignora flexbox y grid, y muchos borran las hojas de
 * estilo. Lo que aquí parece anticuado es lo único que se ve igual en Gmail,
 * Outlook y el correo del móvil.
 *
 * `preheader` es el texto que Gmail enseña en la bandeja junto al asunto. Sin
 * él, ese hueco lo rellena la primera frase visible —que suele ser el nombre de
 * la marca— y se desperdicia la única línea que decide si alguien abre.
 */
function layout(title, body, { preheader = '' } = {}) {
  const contacto = env.SUPPORT_WHATSAPP_URL
    ? `<a href="${env.SUPPORT_WHATSAPP_URL}" style="color:#1a56db;text-decoration:none">WhatsApp</a> ·`
    : '';

  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="color-scheme" content="light only" />
    <title>${title}</title>
  </head>
  <body style="margin:0;padding:0;background:#eef0f4;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a2233;-webkit-font-smoothing:antialiased">

    <!-- Vista previa de la bandeja de entrada. Invisible en el mensaje. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${preheader}</div>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef0f4">
      <tr>
        <td align="center" style="padding:32px 16px">

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">

            <!-- Marca -->
            <tr>
              <td style="padding:0 4px 16px">
                <span style="font-size:17px;font-weight:700;color:#1a2233;letter-spacing:-0.01em">Acosta</span>
                <span style="font-size:17px;font-weight:600;color:#1a56db"> IA &amp; Research</span>
              </td>
            </tr>

            <!-- Contenido -->
            <tr>
              <td style="background:#ffffff;border:1px solid #e2e5ea;border-radius:14px;padding:34px 32px">
                <h1 style="margin:0 0 20px;font-size:21px;line-height:1.3;font-weight:650;color:#1a2233">${title}</h1>
                ${body}
              </td>
            </tr>

            <!-- Pie -->
            <tr>
              <td style="padding:22px 8px 0;font-size:12.5px;line-height:1.7;color:#8b95a6">
                ${contacto}
                <a href="${appUrl()}" style="color:#1a56db;text-decoration:none">acostaresearch.com</a>
                <br />
                <!-- Van en el pie común, y no correo a correo, para que ninguno se
                     quede sin ellos: también los que se añadan mañana. -->
                <a href="${appUrl()}/terminos" style="color:#8b95a6;text-decoration:underline">Términos y Condiciones</a> ·
                <a href="${appUrl()}/privacidad" style="color:#8b95a6;text-decoration:underline">Política de Privacidad</a>
                <br />
                Benicio Gonzalo Acosta Enríquez · Trujillo, Perú
              </td>
            </tr>

          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

/**
 * Correo con el código de verificación.
 *
 * El código va también en el ASUNTO. Es lo que permite leerlo desde la lista de
 * mensajes, sin abrir nada, y con eso mucha gente ya puede volver a la pestaña
 * y teclearlo. Cuando el correo tarda, esa diferencia decide si termina el
 * registro o lo deja.
 *
 * Los dígitos van separados en tres grupos: seis cifras seguidas se copian mal
 * de memoria, y el error se descubre después de teclear, cuando ya frustra.
 */
function emailVerificationCode({ firstName, code, expiresInMinutes }) {
  const grupos = code.slice(0, 3) + '<span style="color:#c3cbd8"> · </span>' + code.slice(3);

  return {
    subject: `${code} es tu código de verificación · Acosta Research`,
    text:
      `Hola ${firstName}:

` +
      `Tu código de verificación es: ${code}
` +
      `Caduca en ${expiresInMinutes} minutos y solo se puede usar una vez.

` +
      'Si no creaste esta cuenta, ignora este mensaje.',
    html: layout(
      `Hola ${escapar(firstName)}, este es tu código`,
      `<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#52606d">
         Escríbelo en la pantalla de verificación y tu cuenta queda activa.
       </p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         <tr>
           <td align="center" style="background:#f2f6fe;border:1px solid #d7e3fb;border-radius:12px;padding:26px 16px">
             <div style="font-size:38px;font-weight:700;letter-spacing:.14em;color:#1a3fa8;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">${grupos}</div>
             <div style="margin-top:10px;font-size:12.5px;color:#7b8794">Caduca en ${expiresInMinutes} minutos</div>
           </td>
         </tr>
       </table>

       <p style="margin:22px 0 0;font-size:13.5px;line-height:1.65;color:#7b8794">
         Solo se puede usar una vez. Si no creaste esta cuenta, ignora este mensaje: sin el
         código no se llega a crear nada.
       </p>`,
      { preheader: `Tu código es ${code}. Caduca en ${expiresInMinutes} minutos.` },
    ),
  };
}

/**
 * El código para cambiar la contraseña de una cuenta que ya existe.
 *
 * Va aparte del de alta y no es una plantilla reutilizada con otro título: este
 * correo llega a quien ya tiene cuenta, y por eso dice algo que el otro no puede
 * decir —«si no has sido tú, tu contraseña sigue siendo la de siempre»—. Quien
 * recibe un código que no pidió necesita saber, en la primera línea, si tiene
 * que hacer algo o no.
 */
function passwordChangeCode({ firstName, code, expiresInMinutes }) {
  const grupos = code.slice(0, 3) + '<span style="color:#c3cbd8"> · </span>' + code.slice(3);

  return {
    subject: `${code} para cambiar tu contraseña · Acosta Research`,
    text:
      `Hola ${firstName}:

` +
      `Tu código para cambiar la contraseña es: ${code}
` +
      `Caduca en ${expiresInMinutes} minutos y solo se puede usar una vez.

` +
      'Si no has pedido este cambio, no hagas nada: tu contraseña sigue siendo la de siempre.',
    html: layout(
      'Tu código para cambiar la contraseña',
      `<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#52606d">
         Hola ${escapar(firstName)}: escríbelo en la pantalla donde lo pediste y elige tu contraseña nueva.
       </p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         <tr>
           <td align="center" style="background:#f2f6fe;border:1px solid #d7e3fb;border-radius:12px;padding:26px 16px">
             <div style="font-size:38px;font-weight:700;letter-spacing:.14em;color:#1a3fa8;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">${grupos}</div>
             <div style="margin-top:10px;font-size:12.5px;color:#7b8794">Caduca en ${expiresInMinutes} minutos</div>
           </td>
         </tr>
       </table>

       <p style="margin:22px 0 0;font-size:13.5px;line-height:1.65;color:#7b8794">
         <b>Si no has pedido este cambio, no hagas nada.</b> Sin este código no se cambia nada y
         tu contraseña sigue siendo la de siempre.
       </p>`,
      { preheader: `Tu código es ${code}. Caduca en ${expiresInMinutes} minutos.` },
    ),
  };
}

/**
 * El código para entrar de nuevo a quien olvidó su contraseña.
 *
 * Es el de `passwordChangeCode` con otro encabezado: aquí quien lo pide no ha
 * entrado, así que el correo dice que es para recuperar el acceso.
 */
function passwordResetCode({ firstName, code, expiresInMinutes }) {
  const grupos = code.slice(0, 3) + '<span style="color:#c3cbd8"> · </span>' + code.slice(3);

  return {
    subject: `${code} para recuperar tu contraseña · Acosta Research`,
    text:
      `Hola ${firstName}:

` +
      `Tu código para recuperar la contraseña es: ${code}
` +
      `Caduca en ${expiresInMinutes} minutos y solo se puede usar una vez.

` +
      'Si no lo pediste tú, ignora este mensaje: tu contraseña sigue siendo la de siempre.',
    html: layout(
      'Tu código para recuperar la contraseña',
      `<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#52606d">
         Hola ${escapar(firstName)}: escríbelo en la pantalla donde lo pediste y elige tu contraseña nueva.
       </p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         <tr>
           <td align="center" style="background:#f2f6fe;border:1px solid #d7e3fb;border-radius:12px;padding:26px 16px">
             <div style="font-size:38px;font-weight:700;letter-spacing:.14em;color:#1a3fa8;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">${grupos}</div>
             <div style="margin-top:10px;font-size:12.5px;color:#7b8794">Caduca en ${expiresInMinutes} minutos</div>
           </td>
         </tr>
       </table>

       <p style="margin:22px 0 0;font-size:13.5px;line-height:1.65;color:#7b8794">
         <b>Si no lo pediste tú, no hagas nada.</b> Sin este código no se cambia nada y
         tu contraseña sigue siendo la de siempre.
       </p>`,
      { preheader: `Tu código es ${code}. Caduca en ${expiresInMinutes} minutos.` },
    ),
  };
}

/**
 * A quien acaba de recibir una cuenta de administrador.
 *
 * Lleva la contraseña dentro, y eso es una decisión incómoda que conviene
 * mirar de frente: la alternativa —dictarla por WhatsApp— es peor, y el primer
 * consejo del correo es cambiarla, que es lo único que la deja de verdad fuera
 * de una bandeja de entrada.
 */
function adminAccountCreated({ firstName, email, password }) {
  return {
    subject: 'Tu cuenta de administrador · Acosta Research',
    text:
      `Hola ${firstName}:

` +
      `Ya tienes una cuenta de administrador en ${appUrl()}.

` +
      `Correo: ${email}
` +
      `Contraseña provisional: ${password}

` +
      'Entra y cámbiala cuanto antes desde Mi cuenta: mientras siga siendo esta, está escrita en un correo.',
    html: layout(
      'Ya tienes acceso al panel',
      `<p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#52606d">
         Hola ${escapar(firstName)}: te hemos creado una cuenta de administrador.
       </p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         <tr>
           <td style="background:#f7f9fc;border:1px solid #e2e8f2;border-radius:12px;padding:18px 20px;font-size:14.5px;line-height:1.8;color:#334155">
             <div><b>Correo:</b> ${escapar(email)}</div>
             <div><b>Contraseña provisional:</b> <span style="font-family:ui-monospace,Menlo,Consolas,monospace">${escapar(password)}</span></div>
           </td>
         </tr>
       </table>

       <p style="margin:22px 0 0;font-size:14.5px;line-height:1.6;color:#52606d">
         Entra en <a href="${appUrl()}/auth/login" style="color:#1a56db;text-decoration:none">${appUrl()}</a>
       </p>

       <p style="margin:18px 0 0;font-size:13.5px;line-height:1.65;color:#7b8794">
         <b>Cámbiala en cuanto entres</b>, desde «Mi cuenta» en el panel. Mientras siga siendo
         esta, la contraseña está escrita en un correo que cualquiera con acceso a tu bandeja
         puede leer.
       </p>`,
      { preheader: 'Tu cuenta de administrador ya está lista.' },
    ),
  };
}

/** Enlace a la aplicación, para el pie de los correos. */
function appUrl() {
  return env.APP_URL;
}

/**
 * Dónde está la guía de instalación en PDF.
 *
 * Por defecto se enlaza la copia de la web, que es donde vivía. `GUIA_URL`
 * permite apuntar a otra —hoy, a la que sirve este mismo backend— sin tocar
 * código, y volver atrás vaciando la variable.
 *
 * Esto no es una preferencia estética: si el enlace apunta a un archivo que no
 * existe, la web responde con su `index.html` y al comprador se le descarga la
 * portada con extensión `.pdf`, en el correo en que acaba de pagar. Que la
 * dirección sea configurable es lo que permite arreglarlo sin depender de que
 * un tercero pueda desplegar.
 */
function guiaUrl() {
  return env.GUIA_URL || `${appUrl()}/guias/guia-instalacion.pdf`;
}

/**
 * Aviso de uso anómalo en una licencia del conector.
 *
 * El tono importa: la mayoría de las veces esto le llega a alguien que no ha
 * hecho nada malo —trabaja desde dos equipos, o le tocó una semana de entrega—.
 * Se le avisa y se le da salida, no se le acusa.
 */
function licenseAlert({ firstName, motivos, revocada }) {
  const lista = motivos.map((m) => `<li style="margin:0 0 6px">${escapar(m)}</li>`).join('');
  const nombre = escapar(firstName);

  const cuerpo = revocada
    ? `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola ${nombre}: hemos
         desactivado temporalmente el acceso de tu licencia al conector, porque el patrón de uso
         sugiere que la URL se está usando desde varias personas a la vez.</p>
       <p style="margin:0 0 14px;font-size:15px;line-height:1.6">Si es un error, respóndenos y
         te la reactivamos el mismo día. No pierdes nada de lo que ya trabajaste.</p>`
    : `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola ${nombre}: hemos
         detectado un uso poco habitual en tu licencia. Todavía no hemos tocado nada, es solo
         un aviso.</p>
       <p style="margin:0 0 14px;font-size:15px;line-height:1.6">Si has compartido tu URL con
         alguien, genera una nueva desde tu panel: la anterior deja de funcionar al instante.</p>`;

  return {
    subject: revocada
      ? 'Tu licencia quedó desactivada · Acosta Research'
      : 'Uso poco habitual en tu licencia · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      revocada
        ? 'Hemos desactivado temporalmente tu licencia del conector por un patrón de uso que sugiere que se está compartiendo. Si es un error, respóndenos y la reactivamos el mismo día.'
        : 'Hemos detectado un uso poco habitual en tu licencia. Todavía no hemos tocado nada. Si compartiste tu URL, genera una nueva desde tu panel.',
      '',
      'Lo que vimos:',
      ...motivos.map((m) => `  · ${m}`),
    ].join('\n'),
    html: layout(revocada ? 'Licencia desactivada' : 'Uso poco habitual', `
      ${cuerpo}
      <ul style="margin:0 0 18px;padding-left:20px;font-size:14px;color:#52606d">${lista}</ul>
      <p style="margin:0;font-size:14px">
        <a href="${appUrl()}" style="color:#1a56db">Abrir mi panel</a>
      </p>`),
  };
}

/**
 * Al comprador, cuando un administrador le revoca la licencia desde el panel.
 *
 * Hasta ahora solo avisaba la vigilancia automática; a quien se le revocaba a
 * mano el conector le dejaba de responder sin una sola línea que explicara por
 * qué, y lo primero que pensaba era que la herramienta se había roto.
 *
 * El motivo lo escribe el administrador en el panel y va tal cual: por eso se
 * escapa, y por eso el diálogo avisa de que el cliente lo va a leer.
 */
function licenseRevoked({ firstName, reason }) {
  const panel = `${appUrl()}/perfil`;
  const motivo = String(reason ?? '').trim();
  const saludo = firstName ? `Hola ${firstName}` : 'Hola';

  return {
    subject: 'Tu licencia del conector quedó desactivada · Acosta Research',
    text: [
      `${saludo}:`,
      '',
      'Hemos desactivado tu licencia del conector. Desde ahora Claude ya no podrá usar tus capítulos ni tus herramientas de tesis.',
      ...(motivo ? ['', `Motivo: ${motivo}`] : []),
      '',
      'Lo que ya trabajaste no se borra: tu proyecto, tus capítulos y tus fuentes se conservan.',
      '',
      'Si crees que es un error o quieres hablarlo, responde a este correo y lo revisamos.',
      '',
      `Tu panel: ${panel}`,
    ].join('\n'),
    html: layout(
      'Tu licencia quedó desactivada',
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">${escapar(saludo)}: hemos
         desactivado tu licencia del conector. Desde ahora Claude ya no podrá usar tus capítulos
         ni tus herramientas de tesis.</p>
       ${
         motivo
           ? `<p style="margin:0 0 18px;padding:14px 16px;background:#f4f5f7;border-radius:10px;
                        font-size:14px;line-height:1.6;color:#4b5563">
                <strong>Motivo:</strong> ${escapar(motivo)}
              </p>`
           : ''
       }
       <p style="margin:0 0 14px;font-size:15px;line-height:1.6">Lo que ya trabajaste no se
         borra: tu proyecto, tus capítulos y tus fuentes se conservan.</p>
       <p style="margin:0 0 22px;font-size:15px;line-height:1.6">Si crees que es un error o
         quieres hablarlo, <strong>responde a este correo</strong> y lo revisamos.</p>
       <p style="margin:0;font-size:14px">
         <a href="${panel}" style="color:#1a56db">Abrir mi panel</a>
       </p>`,
      { preheader: 'El conector dejó de responder. Lo que trabajaste se conserva.' },
    ),
  };
}

/** Importe para los correos del pago manual: en soles (Yape) o en dólares (Western Union). */
function soles(cents, currency = 'PEN') {
  return `${currency === 'USD' ? 'US$' : 'S/'} ${(cents / 100).toFixed(2)}`;
}

/**
 * Aviso al administrador: hay un comprobante de Yape o de Western Union
 * esperando.
 *
 * Va con todo lo que hace falta para decidir —quién, qué plan, cuánto y qué
 * número de operación— porque quien lo lee suele estar en el móvil: si el
 * correo obliga a abrir el panel para saber siquiera de qué va, el comprador
 * espera más.
 */
function manualPaymentReceived({
  buyer,
  planName,
  amountCents,
  currency = 'PEN',
  metodo = 'Yape',
  operationCode,
  paymentId,
}) {
  const enlace = `${appUrl()}/admin?seccion=yape`;
  const operacion = operationCode || 'no lo indicó';
  const esWU = metodo === 'Western Union';
  const etiquetaOperacion = esWU ? 'MTCN' : 'Nº de operación';
  const cotejo = esWU
    ? 'Cóbralo en una agencia o en la app de Western Union con el MTCN antes de aprobarlo'
    : metodo === 'Yape'
      ? 'Compruébalo contra tu Yape antes de aprobarlo'
      : `Compruébalo contra tu ${metodo} antes de aprobarlo`;

  return {
    subject: `${metodo} por revisar: ${buyer.firstName} · ${soles(amountCents, currency)} · ${planName}`,
    text: [
      'Hay un comprobante esperando revisión.',
      '',
      `Comprador:  ${buyer.firstName} ${buyer.lastName} <${buyer.email}>`,
      `Plan:       ${planName}`,
      `Importe:    ${soles(amountCents, currency)}`,
      `${esWU ? 'MTCN:      ' : 'Operación: '} ${operacion}`,
      `Pago:       ${paymentId}`,
      '',
      `Revísalo aquí: ${enlace}`,
    ].join('\n'),
    html: layout(
      `Un ${metodo} esperando revisión`,
      `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">
         <strong>${escapar(buyer.firstName)} ${escapar(buyer.lastName)}</strong> dice haber pagado
         <strong>${soles(amountCents, currency)}</strong> por «${escapar(planName)}».
       </p>
       <table role="presentation" cellpadding="0" cellspacing="0"
              style="margin:0 0 22px;font-size:14px;color:#52606d">
         <tr><td style="padding:3px 14px 3px 0">Correo</td><td>${escapar(buyer.email)}</td></tr>
         <tr><td style="padding:3px 14px 3px 0">${etiquetaOperacion}</td><td>${escapar(operacion)}</td></tr>
         <tr><td style="padding:3px 14px 3px 0">Pago</td><td>${escapar(paymentId)}</td></tr>
       </table>
       <p style="margin:0 0 18px;font-size:14px;line-height:1.6">
         ${cotejo}: la captura demuestra que existe una
         pantalla, no que el dinero haya entrado.
       </p>
       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Ver el comprobante</a>
       </p>`,
    ),
  };
}
/**
 * Fecha larga en español, para el comprador. `null` = sin caducidad.
 *
 * Se fija la zona horaria de Lima en vez de dejar la del servidor: una
 * caducidad guardada a medianoche se leería un día antes o después según dónde
 * corra el proceso, y el comprador está en Perú aunque el VPS esté en Alemania.
 * Es la misma hora con la que `license.limits` cuenta los días.
 */
function fecha(valor) {
  if (!valor) return null;
  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) return null;

  try {
    return d.toLocaleDateString('es-PE', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'America/Lima',
    });
  } catch {
    // Si el Node de turno viniera sin datos de idioma, mejor una fecha fea que
    // un correo roto.
    return d.toISOString().slice(0, 10);
  }
}

/**
 * Cómo empieza un correo de entrega según de dónde vino la compra.
 *
 * Un Yape se aprueba a mano y horas después, así que ahí la frase tiene que
 * decir que ya lo comprobamos: es la respuesta a una espera. En una pasarela el
 * cobro fue instantáneo, y en un canje no hubo cobro ninguno.
 *
 * Devuelve la frase en minúscula porque casi siempre va detrás de «Hola
 * Fulano:». Cuando abre párrafo, `enMayuscula` la ajusta.
 */
function confirmacionDePago(via, planName) {
  const producto = `«${planName}»`;

  if (via === 'yape') return `hemos comprobado tu pago de ${producto}`;
  if (via === 'codigo') return `hemos activado tu código de ${producto}`;
  // Un alumno que entra por el enlace de su universidad o de su asesor.
  if (via === 'grupo') return `hemos activado tu acceso a ${producto} como parte de tu grupo`;
  return `hemos confirmado tu pago de ${producto}`;
}

/** Primera letra en mayúscula, para cuando la frase abre la oración. */
function enMayuscula(frase) {
  return frase.charAt(0).toUpperCase() + frase.slice(1);
}

/**
 * Al comprador: su acceso al método está activo.
 *
 * 28-oct-2026: YA NO LLEVA LA URL. El dueño eligió que la URL no se enseñe al
 * canjear ni vaya por correo: el comprador la saca en su panel («Por dónde
 * vas» → «Obtener mi URL») cuando va a conectar, y el video de conectar se lo
 * enseña. Lo de abajo cuenta por qué antes sí la llevaba.
 *
 * La URL viajaba por correo aun siendo la credencial completa del acceso, y era
 * una decisión, no un descuido. La alternativa —mandarlo al panel a generarla
 * él— mete un paso justo en el momento en que acaba de pagar; y quien paga por
 * Yape ni siquiera está delante de la pantalla cuando aprobamos el
 * comprobante, así que el correo es la única superficie que le alcanza.
 *
 * Lo que hace asumible el riesgo es que rotarla es gratis y está a un botón:
 * si el correo se reenvía sin pensar, «Nueva URL» invalida la anterior al
 * instante.
 *
 * El aviso de «guárdala» no es una fórmula de cortesía: del token solo se
 * guarda su SHA-256, así que este correo es —junto al Claude del comprador— el
 * único sitio del mundo donde esa URL existe.
 *
 * EL ORDEN NO ES ESTÉTICO
 * -----------------------
 * Primero la URL, porque es lo irrecuperable. Y justo después los VIDEOS, por
 * delante de los tres pasos escritos y del PDF.
 *
 * La razón está en las cuentas: de dieciséis licencias repartidas, tres no
 * llegaron a abrir el conector nunca. A ese comprador no lo rescata un
 * documento —el PDF ya existía cuando se perdieron— ni un enlace más abajo,
 * después de que el correo ya haya dicho tres cosas. Los videos suben a botón y
 * la guía baja a enlace secundario: no porque la guía sobre, sino porque quien
 * la iba a leer la encuentra igual, y quien no, necesitaba otra cosa.
 *
 * Si alguien reordena esto, que sea con un número que diga que el orden nuevo
 * funciona mejor. Este viene de los tres que se perdieron.
 */
/**
 * El video que va en el correo del acceso: cómo conectarlo y empezar.
 *
 * Va el video directo y no solo la página de tutoriales (10-oct-2026, a pedido):
 * quien acaba de pagar abre YouTube con un toque, y la página, con trece videos,
 * le pide elegir antes de haber visto nada. Sin el `?si=` con el que YouTube
 * copia el enlace: es su seguimiento de quién lo compartió, no parte del video.
 * Si se regraba, se cambia aquí.
 */
const VIDEO_DE_INICIO = 'https://youtu.be/7L3FihV7seI';

/**
 * El video del correo del código, según quien lo recibe (28-oct): si ese correo
 * ya tiene cuenta, el de «entrar y activar»; si no, el de «crear la cuenta y
 * activar». Sin configurar, el de inicio de siempre.
 */
function videoDeActivar(tieneCuenta) {
  const propio = tieneCuenta ? env.VIDEO_ACTIVAR_CON_CUENTA_URL : env.VIDEO_CREAR_CUENTA_URL;
  return propio || VIDEO_DE_INICIO;
}

/** Dónde se saca la URL desde el 28-oct: ya no se enseña al canjear ni va por correo. */
/**
 * «¿Qué IA usas?» (28-oct): un botón por IA a su página de /conectar, con los
 * pasos, el video y la guía de cada una. Antes solo se explicaba Claude y los
 * clientes de ChatGPT preguntaban por WhatsApp. Gemini no deja conectores
 * propios fuera de EE. UU.: se dice para que no lo intenten.
 */
const IAS_DEL_CONECTOR = [
  ['Claude', 'claude'],
  ['ChatGPT', 'chatgpt'],
  ['Grok', 'grok'],
];
const NOTA_GEMINI = 'Gemini todavía no permite conectores en Perú: usa Claude, ChatGPT o Grok.';

function conectarPorIaTexto() {
  return [
    '¿Qué IA usas? Pasos y video para conectarlo en cada una:',
    ...IAS_DEL_CONECTOR.map(([nombre, ruta]) => `  ${nombre}: ${appUrl()}/conectar/${ruta}`),
    NOTA_GEMINI,
  ];
}

function conectarPorIaHtml() {
  const botones = IAS_DEL_CONECTOR.map(
    ([nombre, ruta]) => `<td style="padding:0 8px 8px 0">
             <a href="${appUrl()}/conectar/${ruta}" style="display:inline-block;padding:10px 18px;
                       font-size:14px;font-weight:650;color:#1a56db;text-decoration:none;
                       border:1px solid #c9d7f7;border-radius:999px;background:#ffffff">Uso ${nombre}</a>
           </td>`,
  ).join('');
  return `
       <p style="margin:0 0 10px;font-size:13px;font-weight:650;color:#52606d">
         ¿QUÉ IA USAS? PASOS Y VIDEO PARA CONECTARLO
       </p>
       <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 4px">
         <tr>${botones}</tr>
       </table>
       <p style="margin:0 0 22px;font-size:12.5px;line-height:1.6;color:#8b95a6">${NOTA_GEMINI}</p>`;
}

const DONDE_LA_URL =
  'En tu panel, en «Por dónde vas», pulsa «Obtener mi URL» y pégala en Claude, ChatGPT o Grok.';

// Desde el 28-oct este correo NO lleva la URL (pedido del dueño): se saca en el
// panel con «Obtener mi URL». Se sigue recibiendo `connectorUrl` para no tocar a
// quien lo llama, pero no se usa.
function licenseReady({ firstName, planName, expiresAt, via }) {
  const panel = `${appUrl()}/perfil`;
  const guia = guiaUrl();
  // /tutoriales se retiró el 20-oct; los correos ya enviados redirigen aquí.
  const videos = `${appUrl()}/perfil/ayuda`;
  const vence = fecha(expiresAt);
  const vigencia = vence ? `Lo tienes hasta el ${vence}.` : 'No caduca.';
  const confirmacion = confirmacionDePago(via, planName);

  return {
    subject: 'Tu acceso al método está activo · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)} y tu acceso ya está activo. ${vigencia}`,
      '',
      // Sin cortar la frase a mitad: el cliente de correo ya envuelve solo, y
      // una línea partida a mano no se encuentra al buscar en la bandeja.
      `Para conectarlo: ${DONDE_LA_URL}`,
      '',
      'EMPIEZA POR AQUÍ — mira este video:',
      VIDEO_DE_INICIO,
      'Cómo conectarlo y empezar, paso a paso.',
      '',
      `Todos los videos (tu primer capítulo, tus fuentes, qué hacer si algo falla): ${videos}`,
      '',
      'Si prefieres leerlo, son tres pasos:',
      '  1. En tu panel, en «Por dónde vas», pulsa «Obtener mi URL» y cópiala.',
      '  2. En Claude: Plugins → Agregar → Agregar conector personalizado, y pégala.',
      '  3. Escríbele «trabajemos mi tesis» y pídele que use el conector.',
      '',
      ...conectarPorIaTexto(),
      '',
      `Guía de instalación con capturas (PDF): ${guia}`,
      `Tu panel: ${panel}`,
      '',
      'Esta licencia es individual. Compartir la URL puede provocar que se desactive.',
    ].join('\n'),
    html: layout(
      'Tu acceso al método está activo',
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))} y tu acceso ya está activo. ${vigencia}</p>

       <p style="margin:0 0 24px;padding:12px 16px;background:#f2f6fe;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#1a3fa8">
         <strong>Para conectarlo:</strong> ${DONDE_LA_URL}
       </p>

       <p style="margin:0 0 10px;font-size:15px;font-weight:650">Empieza por aquí</p>
       <!-- Solo se enumera lo que existe de verdad en /tutoriales. La lista de
            videos vive en la base de datos y la lleva el administrador, así que
            prometer aquí uno que aún no está subido convierte este correo en la
            primera decepción del producto. Al añadir el de las fuentes de
            Scopus, esta línea y su gemela del texto plano se amplían. -->
       <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#52606d">
         Mira este video antes de nada: cómo conectarlo y empezar, paso a paso.
       </p>
       <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px">
         <tr>
           <td style="border-radius:10px;background:#1a56db">
             <a href="${VIDEO_DE_INICIO}" style="display:inline-block;padding:13px 26px;font-size:15px;
                       font-weight:650;color:#ffffff;text-decoration:none">▶ Ver el video</a>
           </td>
         </tr>
       </table>
       <p style="margin:0 0 26px;font-size:13.5px;line-height:1.6;color:#52606d">
         Después, <a href="${videos}" style="color:#1a56db">todos los videos</a>: tu primer capítulo,
         tus fuentes y qué hacer si algo no funciona.
       </p>

       <p style="margin:0 0 10px;font-size:14px;font-weight:650;color:#52606d">
         ¿Prefieres leerlo? Son tres pasos
       </p>
       <table role="presentation" cellpadding="0" cellspacing="0" border="0"
              style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#52606d">
         <tr>
           <td style="padding:0 10px 8px 0;color:#1a56db;font-weight:700">1</td>
           <td style="padding:0 0 8px">En tu panel, en <strong>Por dónde vas</strong>, pulsa <strong>Obtener mi URL</strong> y cópiala.</td>
         </tr>
         <tr>
           <td style="padding:0 10px 8px 0;color:#1a56db;font-weight:700">2</td>
           <td style="padding:0 0 8px">En Claude: <strong>Plugins → Agregar → Agregar conector personalizado</strong>, y pégala.</td>
         </tr>
         <tr>
           <td style="padding:0 10px 0 0;color:#1a56db;font-weight:700">3</td>
           <td>Escríbele «trabajemos mi tesis» y pídele que use el conector.</td>
         </tr>
       </table>
${conectarPorIaHtml()}

       <p style="margin:0 0 10px;font-size:13.5px">
         <a href="${guia}" style="color:#8b95a6">Guía de instalación en PDF, con capturas</a>
       </p>
       <p style="margin:0 0 22px;font-size:13.5px">
         <a href="${panel}" style="color:#8b95a6">Abrir mi panel</a>
       </p>

       <p style="margin:0;font-size:13px;line-height:1.6;color:#8b95a6">
         Esta licencia es individual. Compartir la URL puede provocar que se desactive.
       </p>`,
      { preheader: 'Tu acceso está activo. Saca tu URL del conector en tu panel.' },
    ),
  };
}

/**
 * Al comprador: renovó, y su acceso se alargó.
 *
 * Este correo NO lleva URL, y no por prudencia: es que no existe una nueva.
 * Renovar alarga la misma licencia y conserva el token, precisamente para que
 * no tenga que reinstalar el conector cada trimestre. Mandarle una dirección
 * aquí —aunque fuera la misma— le haría pensar que la que tiene dejó de
 * servir, y acabaría reinstalando sin necesidad.
 */
/**
 * Al comprador, unos días antes de que su acceso caduque.
 *
 * Dos cosas importan más que el aviso en sí. La primera es decirle qué NO
 * pierde: sus fuentes son suyas y están atadas a su cuenta, no a la licencia,
 * así que siguen ahí aunque el acceso caduque. Un correo de caducidad que no
 * aclara eso asusta más de lo que avisa.
 *
 * La segunda es no sonar a cobro. El tesista que va por el capítulo IV no
 * necesita que le metan prisa; necesita saber la fecha para organizarse.
 */
function licenseExpiring({ firstName, planName, expiresAt, dias }) {
  const vence = fecha(expiresAt);
  const planes = `${appUrl()}/planes`;
  const panel = `${appUrl()}/perfil`;
  const cuando = dias === 1 ? 'mañana' : `dentro de ${dias} días`;

  return {
    subject: `Tu acceso al método caduca ${cuando} · Acosta Research`,
    text: [
      `Hola ${firstName}:`,
      '',
      `Tu acceso a ${planName} caduca ${cuando}${vence ? `, el ${vence}` : ''}.`,
      '',
      'A partir de esa fecha, la URL que tienes puesta en Claude deja de responder. No hace falta que borres nada: si renuevas, la misma URL vuelve a funcionar sola.',
      '',
      'Las fuentes que hayas subido tú no se pierden. Están guardadas en tu cuenta, no en la licencia, y siguen ahí cuando vuelvas.',
      '',
      `Renovar: ${planes}`,
      `Tu panel: ${panel}`,
    ].join('\n'),
    html: layout(
      `Tu acceso caduca ${cuando}`,
      `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         tu acceso a <strong>${escapar(planName)}</strong> caduca ${cuando}${vence ? `, el <strong>${vence}</strong>` : ''}.</p>

       <p style="margin:0 0 18px;font-size:15px;line-height:1.6">
         A partir de esa fecha, la URL que tienes puesta en Claude deja de responder.
         No hace falta que borres nada: si renuevas, <strong>la misma URL vuelve a
         funcionar sola</strong>.
       </p>

       <p style="margin:0 0 22px;padding:14px 16px;background:#e7f6ef;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#12734b">
         <strong>Tus fuentes no se pierden.</strong> Las que subiste tú están guardadas en
         tu cuenta, no en la licencia, y siguen ahí cuando vuelvas.
       </p>

       <p style="margin:0 0 14px;font-size:14px">
         <a href="${planes}" style="display:inline-block;padding:11px 20px;background:#1a56db;
            color:#ffffff;border-radius:9px;text-decoration:none;font-weight:600">Renovar mi acceso</a>
       </p>

       <p style="margin:0;font-size:14px">
         <a href="${panel}" style="color:#1a56db">Abrir mi panel</a>
       </p>`,
      { preheader: `Caduca ${cuando}. Tus fuentes se quedan; la URL vuelve a funcionar si renuevas.` },
    ),
  };
}

function licenseRenewed({ firstName, planName, expiresAt, via }) {
  const panel = `${appUrl()}/perfil`;
  const vence = fecha(expiresAt);
  const hasta = vence ? `hasta el ${vence}` : 'sin fecha de caducidad';
  const confirmacion = confirmacionDePago(via, planName);

  return {
    subject: 'Tu acceso al método se renovó · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)}. Tu acceso queda ampliado ${hasta}.`,
      '',
      'No tienes que tocar nada en Claude: sigue funcionando la misma URL que ya tienes instalada. No hace falta volver a añadir el conector.',
      '',
      `Tu panel: ${panel}`,
    ].join('\n'),
    html: layout(
      'Tu acceso se renovó',
      `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))}. Tu acceso queda
         ampliado <strong>${hasta}</strong>.</p>

       <p style="margin:0 0 22px;padding:14px 16px;background:#e7f6ef;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#12734b">
         <strong>No tienes que tocar nada en Claude.</strong> Sigue funcionando la misma URL que
         ya tienes instalada; no hace falta volver a añadir el conector.
       </p>

       <p style="margin:0;font-size:14px">
         <a href="${panel}" style="color:#1a56db">Abrir mi panel</a>
       </p>`,
      { preheader: 'Tu acceso queda ampliado. La URL que ya tienes instalada sigue sirviendo.' },
    ),
  };
}

/**
 * Al dueño de una cuenta: el administrador le cambió el correo.
 *
 * Sale a los dos correos con un texto distinto. El nuevo necesita saber que ya
 * entra con él; el viejo, que desde aquí ya no le llega nada, y a quién
 * escribir si no lo pidió.
 */
function emailChangedByAdmin({ firstName, anterior, nuevo, paraElNuevo }) {
  const acceso = `${appUrl()}/auth/login`;
  const titulo = 'Cambiamos el correo de tu cuenta';

  const cuerpoTexto = paraElNuevo
    ? [
        `Desde ahora entras a Acosta Research con ${nuevo}, y aquí te llegarán los códigos y los avisos.`,
        '',
        'Tu contraseña, tus accesos y tu tesis siguen igual. Si entrabas con Google, vuelve a pulsar «Continuar con Google» con esta cuenta y se enlaza sola.',
        '',
        `Entrar: ${acceso}`,
      ]
    : [
        `El correo de tu cuenta de Acosta Research ahora es ${nuevo}. Desde ahora ya no te llegarán avisos a ${anterior}.`,
        '',
        'Si no lo pediste tú, responde a este mensaje o escríbenos por WhatsApp cuanto antes.',
      ];

  const cuerpoHtml = paraElNuevo
    ? `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         desde ahora entras a Acosta Research con <strong>${escapar(nuevo)}</strong>, y aquí te
         llegarán los códigos y los avisos.</p>

       <p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#4b5563">
         Tu contraseña, tus accesos y tu tesis siguen igual. Si entrabas con Google, vuelve a
         pulsar «Continuar con Google» con esta cuenta y se enlaza sola.
       </p>

       <p style="margin:0;font-size:14px">
         <a href="${acceso}" style="color:#1a56db">Entrar a mi cuenta</a>
       </p>`
    : `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         el correo de tu cuenta de Acosta Research ahora es <strong>${escapar(nuevo)}</strong>.
         Desde ahora ya no te llegarán avisos a ${escapar(anterior)}.</p>

       <p style="margin:0;padding:14px 16px;background:#fdf3e3;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#96590d">
         Si no lo pediste tú, responde a este mensaje o escríbenos por WhatsApp cuanto antes.
       </p>`;

  return {
    subject: `${titulo} · Acosta Research`,
    text: [`Hola ${firstName}:`, '', ...cuerpoTexto].join('\n'),
    html: layout(titulo, cuerpoHtml, {
      preheader: paraElNuevo ? `Ahora entras con ${escapar(nuevo)}.` : `Tu cuenta ahora usa ${escapar(nuevo)}.`,
    }),
  };
}

/**
 * Al comprador: su licencia pasó a otro producto.
 *
 * NO se le pide que regenere la URL, y es a propósito.
 *
 * La URL no depende del producto: cuelga de un token de la licencia, y la
 * licencia es la misma. Lo que cambia es qué capítulos le devuelve el conector,
 * y eso ya está cambiado en el servidor cuando sale este correo. Pedirle que
 * genere una nueva sería, además de innecesario, peligroso: al hacerlo la
 * anterior deja de valer, así que quien empiece y no termine se queda sin
 * acceso por un trámite que no hacía falta.
 *
 * Lo único que puede pasar es que Claude tenga en memoria la lista de capítulos
 * de antes. Eso se arregla abriendo una conversación nueva, y eso sí se dice.
 */
function licenseProductChanged({ firstName, planName, capitulos }) {
  const panel = `${appUrl()}/perfil`;
  const cuantos = capitulos > 0 ? `${capitulos} capítulos` : 'los capítulos del método';

  return {
    subject: `Tu acceso ahora incluye ${planName} · Acosta Research`,
    text: [
      `Hola ${firstName}:`,
      '',
      `Hemos ampliado tu acceso: tu licencia pasa a ${planName}, y desde ahora tienes ${cuantos} disponibles en Claude.`,
      '',
      'No tienes que hacer nada. La misma URL que ya tienes instalada sirve: no hace falta volver a añadir el conector ni generar una nueva.',
      '',
      'Si al preguntarle a Claude te sigue apareciendo la lista de antes, abre una conversación nueva. Claude guarda en memoria los capítulos de la conversación en la que estás, y ahí se le queda la lista vieja.',
      '',
      `Tu panel: ${panel}`,
    ].join('\n'),
    html: layout(
      'Tu acceso se amplió',
      `<p style="margin:0 0 18px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         hemos ampliado tu acceso. Tu licencia pasa a <strong>${escapar(planName)}</strong>, y desde
         ahora tienes ${cuantos} disponibles en Claude.</p>

       <p style="margin:0 0 22px;padding:14px 16px;background:#e7f6ef;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#12734b">
         <strong>No tienes que hacer nada.</strong> La misma URL que ya tienes instalada sirve:
         no hace falta volver a añadir el conector ni generar una nueva.
       </p>

       <p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#4b5563">
         Si al preguntarle a Claude te sigue apareciendo la lista de antes, abre una
         <strong>conversación nueva</strong>. Claude guarda los capítulos de la conversación en
         la que estás, y ahí se le queda la lista vieja.
       </p>

       <p style="margin:0;font-size:14px">
         <a href="${panel}" style="color:#1a56db">Abrir mi panel</a>
       </p>`,
      { preheader: 'Ya está activo. La URL que tienes instalada sigue sirviendo.' },
    ),
  };
}

/**
 * Al comprador: su bolsa de palabras ya está cargada.
 *
 * Antes este correo solo salía en los pagos por Yape. Ahora sale también en los
 * de pasarela, que hasta hoy no recibían nada: quien pagaba con PayPal se
 * quedaba sin una sola línea en su bandeja que demostrara la compra.
 */
function wordsReady({ firstName, planName, words, expiresAt, via }) {
  const enlace = `${appUrl()}/humanizador`;
  const vence = fecha(expiresAt);
  const caduca = vence ? ` Puedes usarlas hasta el ${vence}.` : '';
  const cantidad = new Intl.NumberFormat('es-PE').format(words);
  const confirmacion = confirmacionDePago(via, planName);

  return {
    subject: 'Tu bolsa de palabras está activa · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)} y ya tienes ${cantidad} palabras cargadas en tu cuenta.${caduca}`,
      '',
      `Empezar a usarlas: ${enlace}`,
    ].join('\n'),
    html: layout(
      'Tu bolsa de palabras está activa',
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))} y ya tienes
         <strong>${cantidad} palabras</strong> cargadas en tu cuenta.${caduca}</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Empezar a usarlas</a>
       </p>`,
      { preheader: `${cantidad} palabras cargadas en tu cuenta.` },
    ),
  };
}
/**
 * Al cliente: su membresía de «Preparar documento» está activa.
 *
 * Gemelo de `wordsReady` y de `licenseReady`: sale de `payment.delivery`, que
 * es por donde pasan por igual la pasarela y la aprobación de un Yape.
 */
function documentosReady({ firstName, planName, docsPorMes, expiresAt, via, renovada }) {
  const enlace = `${appUrl()}/preparar-documento`;
  const vence = fecha(expiresAt);
  const hasta = vence ? ` Tu membresía vale hasta el ${vence}.` : '';
  const confirmacion = confirmacionDePago(via, planName);

  const titulo = renovada
    ? 'Tu membresía está renovada'
    : 'Tu membresía de Edición y Traducción está activa';

  return {
    subject: `${titulo} · Acosta Research`,
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)}. Puedes preparar hasta ${docsPorMes} documentos al mes:`,
      'corregir tu inglés académico o traducirlo.' + hasta,
      '',
      `Empezar: ${enlace}`,
    ].join('\n'),
    html: layout(
      titulo,
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))}. Puedes preparar hasta
         <strong>${docsPorMes} documentos al mes</strong>: corregir tu inglés académico,
         o traducirlo a español, inglés, portugués o chino.${hasta}</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Subir mi primer documento</a>
       </p>`,
      { preheader: `Hasta ${docsPorMes} documentos al mes.` },
    ),
  };
}

/**
 * Al comprador: su plan de Epicuro.ai está activo (10-nov-2026). Va a Epicuro,
 * no a acostaresearch.com: allí lo usa.
 */
function epicuroReady({ firstName, planName, expiresAt, via, renovada }) {
  const enlace = env.ACOSTAIA_URL || 'https://epicuro.ai';
  const vence = fecha(expiresAt);
  const hasta = vence ? ` Vale hasta el ${vence}.` : '';
  const confirmacion = confirmacionDePago(via, planName);
  const titulo = renovada ? 'Tu plan de Epicuro.ai está renovado' : 'Tu plan de Epicuro.ai está activo';

  return {
    subject: `${titulo} · Epicuro.ai`,
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)}. Ya puedes usarlo en Epicuro.ai con tu mismo correo.${hasta}`,
      '',
      `Entrar: ${enlace}`,
    ].join('\n'),
    html: layout(
      titulo,
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))}. Ya puedes usarlo en Epicuro.ai
         con tu mismo correo.${hasta}</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Entrar a Epicuro.ai</a>
       </p>`,
      { preheader: `Tu plan de Epicuro.ai está listo.${hasta}` },
    ),
  };
}

/**
 * Al cliente: su plan «Huella IA · 20 al día» está activo o renovado (10-dic-2026).
 *
 * El enlace va a /huella de acostaresearch.com y no a Huella directo: allí
 * inicia sesión (si hace falta) y entra ya reconocido, con sus 20 al día.
 */
function huellaReady({ firstName, planName, topeDiario, expiresAt, via, renovada }) {
  const enlace = `${appUrl()}/huella`;
  const vence = fecha(expiresAt);
  const hasta = vence ? ` Vale hasta el ${vence}.` : '';
  const confirmacion = confirmacionDePago(via, planName);
  const titulo = renovada ? 'Tu plan de Huella IA está renovado' : 'Tu plan de Huella IA está activo';
  const cuantos = `${topeDiario} análisis al día`;

  return {
    subject: `${titulo} · Huella IA`,
    text: [
      `Hola ${firstName}:`,
      '',
      `${enMayuscula(confirmacion)}. Ya tienes ${cuantos} en Huella IA.${hasta}`,
      '',
      'Entra siempre con tu cuenta, desde este enlace o con «Iniciar sesión» en Huella IA:',
      enlace,
    ].join('\n'),
    html: layout(
      titulo,
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         ${confirmacionDePago(via, escapar(planName))}. Ya tienes ${cuantos} en Huella IA.${hasta}</p>

       <p style="margin:0 0 12px;font-size:14px;line-height:1.6">Entra siempre con tu cuenta, desde este
         enlace o con «Iniciar sesión» en Huella IA. Si entras sin sesión, Huella te da los 5 de siempre.</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Abrir Huella IA</a>
       </p>`,
      { preheader: `Tu plan de Huella IA está listo.${hasta}` },
    ),
  };
}

/** Al cliente: su plan de Huella vence en unos días (10-dic-2026). Sale una vez por fecha. */
function huellaPorVencer({ firstName, topeDiario, expiresAt }) {
  const enlace = `${appUrl()}/huella/pagar`;
  const vence = fecha(expiresAt);
  const titulo = 'Tu plan de Huella IA vence pronto';

  return {
    subject: `${titulo} · Huella IA`,
    text: [
      `Hola ${firstName}:`,
      '',
      `Tu plan de Huella IA (${topeDiario} análisis al día) vence el ${vence}. Después vuelves a 5 al día.`,
      'Si lo renuevas antes, los 30 días se suman a los que te quedan.',
      '',
      `Renovar: ${enlace}`,
    ].join('\n'),
    html: layout(
      titulo,
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         tu plan de Huella IA (${topeDiario} análisis al día) vence el ${vence}. Después vuelves a 5 al día.
         Si lo renuevas antes, los 30 días se suman a los que te quedan.</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Renovar mi plan</a>
       </p>`,
      { preheader: `Tu plan de Huella IA vence el ${vence}.` },
    ),
  };
}

/**
 * Al cliente: su documento está listo.
 *
 * El aviso de que lo hizo una IA va aquí también, y no solo en la web, porque
 * este correo es lo que mucha gente lee antes de abrir el archivo. Repetirlo no
 * sobra: lo que sale de aquí lo va a firmar él.
 */
function documentoPreparado({ firstName, servicio, nombre, idioma, intactos, avisos }) {
  const enlace = `${appUrl()}/preparar-documento`;
  const que = idioma ? `${servicio} al ${idioma}` : servicio;

  // El motivo de verdad, no una frase fija. Antes decía siempre «llevaban una
  // nota al pie, una ecuación o una imagen», hasta en documentos que no tienen
  // ninguna, y el cliente no podía arreglar lo que no sabía que había pasado.
  const porQue = (avisos ?? [])
    .map(({ cuantos, donde, motivo }) =>
      `${cuantos} en ${donde}, porque ${motivo}`)
    .join('; ');

  const sinTocar =
    intactos > 0
      ? `Quedaron ${intactos} párrafo${intactos === 1 ? '' : 's'} como estaban` +
        `${porQue ? `: ${porQue}` : ''}. Los verás en la web, con un trozo de cada uno para ` +
        'que los encuentres en tu Word.'
      : '';

  return {
    subject: 'Tu documento está listo · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `Terminamos «${nombre}» (${que}). Ya lo puedes descargar.`,
      '',
      sinTocar,
      sinTocar ? '' : null,
      'Lo preparó un sistema de inteligencia artificial y nadie lo revisó después:',
      'léelo antes de entregarlo o enviarlo a una revista.',
      '',
      `Descargarlo: ${enlace}`,
    ]
      .filter((linea) => linea !== null && linea !== '')
      .join('\n'),
    html: layout(
      'Tu documento está listo',
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         terminamos <strong>${escapar(nombre)}</strong> (${escapar(que)}). Ya lo puedes
         descargar.</p>

       ${sinTocar ? `<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#4b5563">${escapar(sinTocar)}</p>` : ''}

       <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#4b5563">
         Lo preparó un sistema de inteligencia artificial y nadie lo revisó después:
         <strong>léelo antes de entregarlo</strong> o de enviarlo a una revista.</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Descargar mi documento</a>
       </p>`,
      { preheader: `${escapar(nombre)} ya está listo.` },
    ),
  };
}

/**
 * Al cliente: su documento no salió.
 *
 * Lo primero que dice es que no le costó nada, porque es lo primero que va a
 * preguntar. El motivo va tal cual, sin adornar: si el documento tenía algo
 * raro, quien lo puede arreglar es él.
 */
function documentoFallido({ firstName, servicio, nombre, motivo }) {
  const enlace = `${appUrl()}/preparar-documento`;

  return {
    subject: 'No pudimos preparar tu documento · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `No pudimos terminar «${nombre}» (${servicio}).`,
      '',
      'NO te descontó ningún documento de tu membresía: lo que no sale, no se cobra.',
      '',
      `Qué pasó: ${motivo}`,
      '',
      `Volver a intentarlo: ${enlace}`,
    ].join('\n'),
    html: layout(
      'No pudimos preparar tu documento',
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}:
         no pudimos terminar <strong>${escapar(nombre)}</strong> (${escapar(servicio)}).</p>

       <p style="margin:0 0 20px;font-size:15px;line-height:1.6">
         <strong>No te descontó ningún documento de tu membresía</strong>: lo que no sale,
         no se cobra.</p>

       <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#4b5563">
         Qué pasó: ${escapar(motivo ?? 'no lo sabemos con detalle.')}</p>

       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Volver a intentarlo</a>
       </p>`,
      { preheader: 'No se te descontó ningún documento.' },
    ),
  };
}

/**
 * Al comprador: no pudimos dar el pago por bueno.
 *
 * El motivo lo escribe el administrador y se le enseña tal cual, así que el
 * correo no lo adorna: lo que hace falta es que sepa exactamente qué corregir.
 */
function manualPaymentRejected({ firstName, planName, motivo }) {
  const enlace = `${appUrl()}/checkout`;

  return {
    subject: 'No pudimos confirmar tu pago · Acosta Research',
    text: [
      `Hola ${firstName}:`,
      '',
      `Revisamos el comprobante que enviaste para «${planName}» y no hemos podido darlo por bueno.`,
      '',
      `Motivo: ${motivo}`,
      '',
      'No se te ha cobrado nada por nuestra parte. Si crees que es un error, respóndenos y lo miramos.',
      '',
      `Volver a intentarlo: ${enlace}`,
    ].join('\n'),
    html: layout(
      'No pudimos confirmar tu pago',
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola ${escapar(firstName)}: revisamos el
         comprobante que enviaste para <strong>${escapar(planName)}</strong> y no hemos podido darlo
         por bueno.</p>
       <p style="margin:0 0 18px;padding:14px 16px;background:#fdf1f1;border-radius:10px;
                 font-size:14px;line-height:1.6;color:#8b2c2c">${parrafo(motivo)}</p>
       <p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#52606d">
         Por nuestra parte no se te ha cobrado nada. Si crees que es un error, respóndenos a este
         mensaje y lo miramos contigo.
       </p>
       <p style="margin:0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Volver a intentarlo</a>
       </p>`,
    ),
  };
}

/**
 * Al comprador que pagó fuera de la web: aquí está tu código de activación.
 *
 * Es el correo de quien pagó por Western Union, por transferencia o por un Yape
 * que llegó al WhatsApp, y todavía no tiene cuenta. No puede recibir la URL del
 * conector —esa nace al canjear, y el canje necesita una cuenta—, así que lo que
 * recibe es el código y el camino para llegar a ella.
 *
 * EL CÓDIGO VA TAMBIÉN EN EL ASUNTO
 * ----------------------------------
 * Por lo mismo que el de verificación: entre que se paga y se crea la cuenta
 * pasan horas o días, y este correo se busca en la bandeja mucho después. Con
 * el código en el asunto se encuentra sin abrir nada.
 *
 * EL ORDEN DE LOS PASOS IMPORTA
 * ------------------------------
 * Primero crear la cuenta, después canjear: canjear pide sesión iniciada.
 * Decirlo en ese orden evita el mensaje de «no encuentro dónde meterlo».
 *
 * Se canjea en la página de precios, que es el único sitio donde se puede. Con
 * un solo código el enlace lo lleva ya escrito en el recuadro.
 */
/**
 * `conector` dice qué recibe al canjear: la URL que se pega en Claude, o los
 * documentos de una membresía de «Preparar documento», que no instala nada.
 * Prometerle un conector a quien compró documentos le deja esperando un correo
 * que no va a llegar.
 */
/**
 * `tieneCuenta` (28-oct): si el correo del comprador ya tiene cuenta, el primer
 * paso es entrar con ella en vez de crear una, y el video es el de «entrar y
 * activar». Lo decide quien envía (`avisarDelCodigo`), mirando la base.
 *
 * SIN BOTÓN (28-oct, pedido del dueño): el correo ya no trae «Activar mi
 * acceso». Va el código y dos pasos: crear la cuenta (o entrar) y pegarlo en la
 * página de precios, en «¿Pagaste por Yape o transferencia?». El enlace a la
 * página va sin el código: se pega a mano, como enseña el video. La página
 * /auth/activar sigue viva para los correos que ya salieron con el botón.
 */
function activationCode({ codes, planName, expiresAt, conector = true, tieneCuenta = false }) {
  const video = videoDeActivar(tieneCuenta);
  const registro = `${appUrl()}/auth/registro`;
  const acceso = `${appUrl()}/auth/login`;
  const canje = `${appUrl()}/planes`;
  const vence = fecha(expiresAt);
  const caduca = vence ? ` Tienes hasta el ${vence} para canjearlo.` : '';
  const varios = codes.length > 1;
  const titulo = varios ? 'Tus códigos de activación' : 'Tu código de activación';
  const recuadro = '«¿Pagaste por Yape o transferencia?»';

  const bloques = codes
    .map(
      (codigo) => `<tr>
           <td align="center" style="background:#f2f6fe;border:1px solid #d7e3fb;border-radius:12px;
                     padding:22px 16px">
             <div style="font-family:Consolas,'Courier New',monospace;font-size:23px;font-weight:700;
                         letter-spacing:.06em;color:#1a3fa8;word-break:break-all">${escapar(codigo)}</div>
           </td>
         </tr>
         <tr><td style="height:10px;line-height:10px">&nbsp;</td></tr>`,
    )
    .join('');

  const paso1Texto = tieneCuenta
    ? `Entra con tu cuenta en ${acceso}`
    : `Crea tu cuenta en ${registro} (con este mismo correo)`;
  const paso1Html = tieneCuenta
    ? `Entra con tu cuenta en <a href="${acceso}" style="color:#1a56db">acostaresearch.com</a>.`
    : `Crea tu cuenta en <a href="${registro}" style="color:#1a56db">acostaresearch.com</a>,
       con este mismo correo.`;
  const paso2Texto = `En la página de precios (${canje}), en ${recuadro}, pega ${varios ? 'cada código' : 'tu código'} y pulsa «Canjear».`;
  const paso2Html = `En <a href="${canje}" style="color:#1a56db">la página de precios</a>, en
       <strong>${recuadro}</strong>, pega ${varios ? 'cada código' : 'tu código'} y pulsa
       <strong>«Canjear»</strong>.`;
  const despues = conector
    ? `En cuanto lo canjees entras a tu panel. Para conectarlo: ${DONDE_LA_URL}`
    : 'En cuanto lo canjees podrás preparar tus documentos desde la web. No hay nada que instalar.';

  return {
    // Con un solo código —que es el caso normal— va en el asunto. Con varios no
    // cabe, y quien compra un lote no lo busca de memoria.
    subject: varios
      ? `${titulo} · Acosta Research`
      : `${codes[0]} es tu código de activación · Acosta Research`,
    text: [
      'Hola:',
      '',
      `Recibimos tu pago de «${planName}».`,
      '',
      `${varios ? 'Tus códigos de activación son' : 'Tu código de activación es'}:`,
      ...codes.map((codigo) => `  ${codigo}`),
      `${varios ? 'Son' : 'Es'} de un solo uso.${caduca}`,
      '',
      'Cómo activarlo:',
      `  1. ${paso1Texto}.`,
      `  2. ${paso2Texto}`,
      '',
      despues,
      '',
      // La guía va ya con el código (24-oct, Benicio): quien paga quiere ver
      // cómo se instala sin esperar al segundo correo.
      ...(conector
        ? ['Cómo activarlo, en video:', video, `Guía de instalación con capturas (PDF): ${guiaUrl()}`, '', ...conectarPorIaTexto(), '']
        : []),
      'Si algo no te cuadra, respóndenos a este mensaje.',
    ].join('\n'),
    html: layout(
      titulo,
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">Hola: recibimos tu pago de
         <strong>${escapar(planName)}</strong>. ${varios ? 'Estos son tus códigos' : 'Este es tu código'}
         de activación:</p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         ${bloques}
       </table>

       <p style="margin:4px 0 22px;font-size:13.5px;line-height:1.65;color:#7b8794">
         ${varios ? 'Son de un solo uso' : 'Es de un solo uso'}.${caduca}
       </p>

       <p style="margin:0 0 10px;font-size:15px;font-weight:650">Cómo activarlo</p>
       <table role="presentation" cellpadding="0" cellspacing="0" border="0"
              style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#52606d">
         <tr>
           <td style="padding:0 10px 8px 0;color:#1a56db;font-weight:700;vertical-align:top">1</td>
           <td style="padding:0 0 8px">${paso1Html}</td>
         </tr>
         <tr>
           <td style="padding:0 10px 0 0;color:#1a56db;font-weight:700;vertical-align:top">2</td>
           <td>${paso2Html}</td>
         </tr>
       </table>

       <p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#52606d">${despues}</p>
${
  conector
    ? `
       <p style="margin:0 0 10px;font-size:13px;font-weight:650;color:#52606d">
         CÓMO ACTIVARLO, EN VIDEO
       </p>
       <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 12px">
         <tr>
           <td style="border-radius:10px;background:#1a56db">
             <a href="${video}" style="display:inline-block;padding:13px 26px;font-size:15px;
                       font-weight:650;color:#ffffff;text-decoration:none">▶ Ver el video</a>
           </td>
         </tr>
       </table>
       <p style="margin:0 0 22px;font-size:13.5px">
         <a href="${guiaUrl()}" style="color:#1a56db">Guía de instalación en PDF, con capturas</a>
       </p>
${conectarPorIaHtml()}
`
    : ''
}
       <p style="margin:0;font-size:13.5px;line-height:1.65;color:#7b8794">
         Si algo no te cuadra, responde a este mensaje y lo miramos.
       </p>`,
      {
        preheader: varios
          ? `${codes.length} códigos de activación de ${escapar(planName)}.`
          : `Tu código es ${escapar(codes[0])}. Créalo o entra y canjéalo en la página de precios.`,
      },
    ),
  };
}

// ── Libro de Reclamaciones ─────────────────────────────────────────────────

/**
 * Lo que escribió otro, listo para ir dentro del HTML.
 *
 * Se pensó para el Libro de Reclamaciones, pero no era el primer texto de fuera
 * en un correo: el nombre lo escribe quien se registra, y el correo del código
 * se manda a la dirección que ÉL pone. Un «<a href>» por nombre llegaba como
 * enlace de verdad al buzón de otra persona, con nuestra firma debajo. Por eso
 * pasa por aquí todo lo que no es una constante: nombres, planes, motivos, el
 * número de operación de un Yape.
 */
function escapar(texto) {
  return String(texto ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** Igual, conservando los saltos de línea de un texto largo. */
function parrafo(texto) {
  return escapar(texto).replace(/\r?\n/g, '<br />');
}

const TIPO_DE_HOJA = { RECLAMO: 'Reclamo', QUEJA: 'Queja' };
const TIPO_DE_BIEN = { PRODUCTO: 'Producto', SERVICIO: 'Servicio' };
const DOCUMENTO = { DNI: 'DNI', CE: 'Carné de extranjería', PASAPORTE: 'Pasaporte' };

/** Las leyendas del anexo del reglamento. Van literales: no se adornan. */
const LEYENDAS_DEL_LIBRO = [
  'Reclamo: disconformidad relacionada con los productos o servicios. Queja: disconformidad no ' +
    'relacionada con los productos o servicios, o malestar o descontento respecto a la atención al público.',
  'La formulación del reclamo no impide acudir a otras vías de solución de controversias ni es ' +
    'requisito previo para interponer una denuncia ante el INDECOPI.',
  'El proveedor debe dar respuesta al reclamo o queja en un plazo no mayor a quince (15) días ' +
    'hábiles improrrogables.',
];

const conValor = ([, valor]) => valor !== null && valor !== undefined && valor !== '';

function bloqueDeDatos(titulo, pares) {
  const filas = pares
    .filter(conValor)
    .map(
      ([clave, valor]) => `<tr>
           <td style="padding:4px 14px 4px 0;vertical-align:top;white-space:nowrap;color:#7b8794">${clave}</td>
           <td style="padding:4px 0;vertical-align:top;color:#1a2233">${parrafo(valor)}</td>
         </tr>`,
    )
    .join('');

  return `<p style="margin:22px 0 6px;font-size:12.5px;font-weight:650;letter-spacing:.03em;color:#52606d">${titulo}</p>
     <table role="presentation" cellpadding="0" cellspacing="0" border="0"
            style="font-size:14px;line-height:1.55">${filas}</table>`;
}

/** La hoja entera, en HTML y en texto, tal como la ve el consumidor en la web. */
function hojaDeReclamacion({ reclamo, proveedor, fechaTexto }) {
  const secciones = [
    [
      'PROVEEDOR',
      [
        ['Razón social', proveedor.razonSocial],
        ['RUC', proveedor.ruc],
        ['Domicilio', proveedor.domicilio],
      ],
    ],
    [
      '1. IDENTIFICACIÓN DEL CONSUMIDOR RECLAMANTE',
      [
        ['Nombre', reclamo.nombre],
        [DOCUMENTO[reclamo.tipoDocumento] ?? reclamo.tipoDocumento, reclamo.numeroDocumento],
        ['Domicilio', reclamo.domicilio],
        ['Teléfono', reclamo.telefono],
        ['Correo', reclamo.email],
        ['Padre, madre o apoderado', reclamo.apoderado],
      ],
    ],
    [
      '2. IDENTIFICACIÓN DEL BIEN CONTRATADO',
      [
        ['Tipo', TIPO_DE_BIEN[reclamo.tipoBien]],
        [
          'Monto reclamado',
          reclamo.montoReclamado === null ? null : `S/ ${Number(reclamo.montoReclamado).toFixed(2)}`,
        ],
        ['Descripción', reclamo.descripcionBien],
      ],
    ],
    [
      '3. DETALLE DE LA RECLAMACIÓN Y PEDIDO DEL CONSUMIDOR',
      [
        ['Tipo', TIPO_DE_HOJA[reclamo.tipo]],
        ['Detalle', reclamo.detalle],
        ['Pedido', reclamo.pedido],
      ],
    ],
  ];

  return {
    html:
      `<p style="margin:18px 0 0;font-size:14px;color:#52606d">Hoja de reclamación
         Nº <strong style="color:#1a2233">${reclamo.codigo}</strong> · ${escapar(fechaTexto)}</p>` +
      secciones.map(([titulo, pares]) => bloqueDeDatos(titulo, pares)).join(''),
    text: [
      `Hoja de reclamación Nº ${reclamo.codigo}`,
      `Fecha: ${fechaTexto}`,
      '',
      ...secciones.flatMap(([titulo, pares]) => [
        titulo,
        ...pares.filter(conValor).map(([clave, valor]) => `  ${clave}: ${valor}`),
        '',
      ]),
    ],
  };
}

const leyendasHtml = (leyendas) =>
  `<p style="margin:24px 0 0;font-size:12.5px;line-height:1.6;color:#7b8794">${leyendas.join('<br /><br />')}</p>`;

const nombreDePila = (nombre) => escapar(String(nombre).trim().split(/\s+/)[0]);

/**
 * Al consumidor: la copia de su hoja.
 *
 * El reglamento pide entregarla en el momento. Va entera —no un «hemos recibido
 * tu reclamo»— porque es su constancia: si mañana tiene que ir a INDECOPI, esto
 * es lo que enseña.
 */
function reclamoRegistrado({ reclamo, proveedor, fechaTexto, limiteTexto }) {
  const tipo = TIPO_DE_HOJA[reclamo.tipo].toLowerCase();
  const hoja = hojaDeReclamacion({ reclamo, proveedor, fechaTexto });

  return {
    subject: `Hoja de reclamación Nº ${reclamo.codigo} · Acosta Research`,
    text: [
      `Hola ${reclamo.nombre}:`,
      '',
      `Registramos tu ${tipo} en nuestro Libro de Reclamaciones. Esta es la copia de tu hoja: guárdala.`,
      `Te responderemos a este correo a más tardar el ${limiteTexto}.`,
      '',
      ...hoja.text,
      ...LEYENDAS_DEL_LIBRO,
    ].join('\n'),
    html: layout(
      `Registramos tu ${tipo}`,
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola ${nombreDePila(reclamo.nombre)}:
         registramos tu ${tipo} en nuestro Libro de Reclamaciones. Esta es la copia de tu hoja;
         guárdala.</p>
       <p style="margin:0;padding:14px 16px;background:#f2f6fe;border-radius:10px;font-size:14px;
                 line-height:1.6;color:#1a3fa8">
         Te responderemos a este correo a más tardar el <strong>${escapar(limiteTexto)}</strong>.
       </p>
       ${hoja.html}
       ${leyendasHtml(LEYENDAS_DEL_LIBRO)}`,
      { preheader: `Hoja Nº ${reclamo.codigo}. Te respondemos a más tardar el ${limiteTexto}.` },
    ),
  };
}

/**
 * Al administrador: ha llegado una hoja, y cuándo vence.
 *
 * El plazo va en el asunto porque es lo único que no espera: se ve en la bandeja
 * sin abrir el correo.
 */
/**
 * Al administrador, cuando el detector corta o avisa a una licencia sin que
 * nadie lo haya pedido. Lleva el reporte entero —señales y cifras— para decidir
 * desde el correo si fue una falsa alarma y hay que reactivarla.
 */
function licenciaVigiladaAdmin({ comprador, producto, licenseId, accion, motivos, metricas }) {
  const enlace = `${appUrl()}/admin/licencias`;
  const titulos = {
    REVOCADA: 'El detector revocó una licencia',
    AVISADA: 'El detector avisó a un comprador',
    REVISAR: 'Sospecha alta sin tocar la licencia',
  };
  const explicaciones = {
    REVOCADA:
      'El comprador ya no puede usar el conector y le llegó un correo con el motivo. Si es una ' +
      'falsa alarma, reactívala desde el panel: su URL no cambia.',
    AVISADA:
      'Primera advertencia: la licencia sigue activa y al comprador le llegó un aviso. Si ' +
      'vuelve a saltar pasadas 12 horas, se revoca sola.',
    REVISAR:
      'Solo hay volumen o muchas conversaciones, que un tesista que trabaja mucho produce sin ' +
      'compartir nada. No se revocó ni se avisó al comprador: míralo tú.',
  };
  const cifras = metricas
    ? [
        ['Llamadas en 24 h', String(metricas.llamadas24)],
        ['Mediana diaria', String(metricas.medianaDiaria)],
        ['Conversaciones en 24 h', String(metricas.sesionesDistintas24)],
        ['Solapes entre conversaciones', String(metricas.solapes)],
        ['Consultas incoherentes', String(metricas.incoherentes)],
      ]
    : [];

  return {
    subject: `${titulos[accion]}: ${comprador.nombre}`,
    text: [
      titulos[accion],
      '',
      `Comprador: ${comprador.nombre} <${comprador.email}>`,
      `Producto:  ${producto}`,
      `Licencia:  ${licenseId}`,
      '',
      explicaciones[accion],
      '',
      'Lo que vio el detector:',
      ...motivos.map((m) => `  · ${m}`),
      ...(cifras.length ? ['', ...cifras.map(([k, v]) => `${k}: ${v}`)] : []),
      '',
      `Panel: ${enlace}`,
    ].join('\n'),
    html: layout(
      titulos[accion],
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">
         <strong>${escapar(comprador.nombre)}</strong> (${escapar(comprador.email)}) ·
         ${escapar(producto)}
       </p>
       <p style="margin:0 0 14px;font-size:15px;line-height:1.6">${escapar(explicaciones[accion])}</p>
       ${bloqueDeDatos('LO QUE VIO EL DETECTOR', motivos.map((m, i) => [`Señal ${i + 1}`, m]))}
       ${cifras.length ? bloqueDeDatos('CIFRAS', cifras) : ''}
       <p style="margin:22px 0 0;font-size:13px;color:#52606d">Licencia ${escapar(licenseId)}</p>
       <p style="margin:8px 0 0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Abrir las licencias en el panel</a>
       </p>`,
    ),
  };
}

function reclamoRecibidoAdmin({ reclamo, fechaTexto, limiteTexto }) {
  const enlace = `${appUrl()}/admin`;
  const tipo = TIPO_DE_HOJA[reclamo.tipo];

  return {
    subject: `${tipo} Nº ${reclamo.codigo}: responder antes del ${limiteTexto}`,
    text: [
      'Ha llegado una hoja al Libro de Reclamaciones.',
      '',
      `De:       ${reclamo.nombre} <${reclamo.email}>`,
      `Fecha:    ${fechaTexto}`,
      `Sobre:    ${reclamo.descripcionBien}`,
      '',
      `Detalle:  ${reclamo.detalle}`,
      '',
      `Pedido:   ${reclamo.pedido}`,
      '',
      `Plazo:    ${limiteTexto} (15 días hábiles, improrrogables).`,
      `Respóndela desde el panel: ${enlace}`,
    ].join('\n'),
    html: layout(
      `${tipo} en el Libro de Reclamaciones`,
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">
         <strong>${escapar(reclamo.nombre)}</strong> (${escapar(reclamo.email)}) presentó la hoja
         Nº <strong>${reclamo.codigo}</strong> el ${escapar(fechaTexto)}.
       </p>
       <p style="margin:0;padding:14px 16px;background:#fdf1f1;border-radius:10px;font-size:14px;
                 line-height:1.6;color:#8b2c2c">
         Hay que responderla a más tardar el <strong>${escapar(limiteTexto)}</strong>. El plazo es
         improrrogable y no responder es sancionable.
       </p>
       ${bloqueDeDatos('LO QUE CUENTA', [
         ['Sobre', reclamo.descripcionBien],
         ['Detalle', reclamo.detalle],
         ['Pedido', reclamo.pedido],
       ])}
       <p style="margin:22px 0 0;font-size:14px">
         <a href="${enlace}" style="color:#1a56db">Responder desde el panel</a>
       </p>`,
    ),
  };
}

/**
 * Al consumidor: la respuesta a su hoja.
 *
 * La respuesta la escribe el administrador y va tal cual, escapada: es la parte
 * del libro que queda escrita a nuestro nombre. Debajo va su hoja, para que la
 * respuesta se lea junto a lo que contesta.
 */
function reclamoRespondido({ reclamo, proveedor, fechaTexto, respuestaTexto }) {
  const tipo = TIPO_DE_HOJA[reclamo.tipo].toLowerCase();
  const hoja = hojaDeReclamacion({ reclamo, proveedor, fechaTexto });

  return {
    subject: `Respuesta a tu hoja de reclamación Nº ${reclamo.codigo} · Acosta Research`,
    text: [
      `Hola ${reclamo.nombre}:`,
      '',
      `Esta es nuestra respuesta a tu ${tipo} Nº ${reclamo.codigo}, del ${fechaTexto}:`,
      '',
      reclamo.respuesta,
      '',
      `Fecha de la respuesta: ${respuestaTexto}`,
      '',
      ...hoja.text,
      LEYENDAS_DEL_LIBRO[1],
      '',
      'Si algo no te queda claro, responde a este correo.',
    ].join('\n'),
    html: layout(
      'Respuesta a tu hoja de reclamación',
      `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">Hola ${nombreDePila(reclamo.nombre)}:
         esta es nuestra respuesta a tu ${tipo} Nº <strong>${reclamo.codigo}</strong>, del
         ${escapar(fechaTexto)}.</p>
       <div style="margin:0;padding:16px 18px;background:#f2f6fe;border-left:3px solid #1a56db;
                   border-radius:0 10px 10px 0;font-size:14.5px;line-height:1.65;color:#1a2233">
         ${parrafo(reclamo.respuesta)}
       </div>
       ${bloqueDeDatos('4. OBSERVACIONES Y ACCIONES ADOPTADAS POR EL PROVEEDOR', [
         ['Fecha de la respuesta', respuestaTexto],
       ])}
       ${hoja.html}
       ${leyendasHtml([LEYENDAS_DEL_LIBRO[1]])}
       <p style="margin:18px 0 0;font-size:13.5px;line-height:1.65;color:#7b8794">
         Si algo no te queda claro, responde a este correo.
       </p>`,
      { preheader: `Nuestra respuesta a tu hoja Nº ${reclamo.codigo}.` },
    ),
  };
}

// ── Sorteos ───────────────────────────────────────────────────────────────

/**
 * Al ganador de un sorteo, con su código de cortesía.
 *
 * Gemelo de `activationCode`, pero sin «recibimos tu pago»: aquí nadie pagó.
 * El código solo existe en claro en este correo y en la pantalla del
 * administrador que giró la ruleta.
 */
function ganadorDelSorteo({ nombre, sorteo, premio, duracionDias, codigo, activado = false }) {
  const registro = `${appUrl()}/auth/registro`;
  const canje = `${appUrl()}/planes?codigo=${encodeURIComponent(codigo)}`;
  const saludo = nombre ? `Hola, ${nombreDePila(nombre)}:` : 'Hola:';
  const tiempo = duracionDias > 0 ? ` por ${duracionDias} días` : '';

  if (activado) {
    const panel = `${appUrl()}/perfil`;
    return {
      subject: '¡Ganaste el sorteo de Acosta Research!',
      text: [
        saludo,
        `Ganaste el sorteo «${sorteo}». Tu premio: ${premio}${tiempo}.`,
        `Tu premio ya está activo en tu cuenta. Entra en tu panel: ${panel}`,
        'Recibirás también el correo con las instrucciones de tu acceso.',
      ].join('\n\n'),
      html: layout('¡Ganaste el sorteo!',
        `<p>${escapar(saludo)} Ganaste el sorteo <strong>«${escapar(sorteo)}»</strong>.</p>
         <p>Tu premio: <strong>${escapar(premio)}${escapar(tiempo)}</strong>.</p>
         <p>Tu premio ya está activo en tu cuenta. <a href="${panel}">Entra en tu panel</a>.</p>
         <p>Recibirás también el correo con las instrucciones de tu acceso.</p>`),
    };
  }

  return {
    subject: '¡Ganaste el sorteo de Acosta Research!',
    text: [
      saludo,
      '',
      `Ganaste el sorteo «${sorteo}». Tu premio: ${premio}${tiempo}.`,
      '',
      'Este es tu código de activación:',
      '',
      `  ${codigo}`,
      '',
      'Guárdalo: es de un solo uso y no podemos volver a mostrártelo.',
      '',
      'Cómo activarlo, en dos pasos:',
      `  1. Crea tu cuenta en ${registro} (te pedimos un código de 6 cifras por correo para verificarla).`,
      `  2. Entra en ${canje}, pega el código en «¿Compraste por Yape o transferencia?» y pulsa Canjear.`,
      '',
      'En cuanto lo canjees te llega otro correo con tu URL personal del conector, que es lo que se pega en Claude.',
      '',
      'Si algo no te cuadra, respóndenos a este mensaje.',
    ].join('\n'),
    html: layout(
      '¡Ganaste el sorteo!',
      `<p style="margin:0 0 20px;font-size:15px;line-height:1.6">${escapar(saludo)} ganaste el
         sorteo <strong>«${escapar(sorteo)}»</strong>. Tu premio:
         <strong>${escapar(premio)}${escapar(tiempo)}</strong>.</p>

       <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
         <tr>
           <td align="center" style="background:#f2f6fe;border:1px solid #d7e3fb;border-radius:12px;
                     padding:22px 16px">
             <div style="font-family:Consolas,'Courier New',monospace;font-size:23px;font-weight:700;
                         letter-spacing:.06em;color:#1a3fa8;word-break:break-all">${escapar(codigo)}</div>
           </td>
         </tr>
       </table>

       <p style="margin:12px 0 24px;font-size:13.5px;line-height:1.65;color:#7b8794">
         Guárdalo: es de un solo uso y no podemos volver a mostrártelo.
       </p>

       <p style="margin:0 0 10px;font-size:13px;font-weight:650;color:#52606d">
         CÓMO ACTIVARLO, EN DOS PASOS
       </p>
       <p style="margin:0 0 10px;font-size:14.5px;line-height:1.65">
         <strong>1.</strong> Crea tu cuenta en
         <a href="${registro}" style="color:#1a56db">acostaresearch.com</a>. Te pedimos un código
         de 6 cifras por correo para verificarla.
       </p>
       <p style="margin:0 0 22px;font-size:14.5px;line-height:1.65">
         <strong>2.</strong> Entra en <a href="${canje}" style="color:#1a56db">la página de
         precios</a>, pega el código en «¿Compraste por Yape o transferencia?», arriba a la
         derecha, y pulsa Canjear.
       </p>

       <p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#52606d">
         En cuanto lo canjees te llega otro correo con tu URL personal del conector, que es lo
         que se pega en Claude.
       </p>

       <p style="margin:0;font-size:13.5px;line-height:1.65;color:#7b8794">
         Si algo no te cuadra, responde a este mensaje y lo miramos.
       </p>`,
      { preheader: `Tu código es ${escapar(codigo)}. Se canjea en la página de precios.` },
    ),
  };
}

module.exports = {
  emailVerificationCode,
  passwordChangeCode,
  passwordResetCode,
  adminAccountCreated,
  licenseAlert,
  // Al revocar a mano desde el panel. La vigilancia usa `licenseAlert`.
  licenseRevoked,
  // Al administrador, con el reporte de lo que hizo la vigilancia.
  licenciaVigiladaAdmin,
  manualPaymentReceived,
  // Los tres de entrega salen de `payment.delivery`, que es el punto por donde
  // pasan por igual la pasarela y la aprobación de un Yape.
  licenseReady,
  licenseRenewed,
  licenseProductChanged,
  emailChangedByAdmin,
  // Este no sale de una compra, sino del aviso diario de caducidades.
  licenseExpiring,
  wordsReady,
  // «Preparar documento»: la membresía sale de `payment.delivery`; los dos de
  // cada trabajo, de `preparar.service`.
  documentosReady,
  epicuroReady,
  huellaReady,
  huellaPorVencer,
  documentoPreparado,
  documentoFallido,
  manualPaymentRejected,
  // Al comprador que pagó fuera de la web y todavía no tiene cuenta.
  activationCode,
  // Los tres del Libro de Reclamaciones, que salen de `reclamo.service`.
  reclamoRegistrado,
  reclamoRecibidoAdmin,
  reclamoRespondido,
  // Al ganador de un sorteo, desde `modules/sorteos`.
  ganadorDelSorteo,
  appUrl,
  // Las piezas del marco, para los correos que viven en su módulo (los de
  // avance y de referidos, en `modules/avisos` y `modules/referidos`).
  layout,
  escapar,
  fecha,
};
