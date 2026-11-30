/**
 * Vigía externo: avisa al móvil si la API o la web dejan de responder.
 *
 * Vive en Cloudflare y no en el VPS a propósito: si el servidor entero se cae
 * (Hetzner, el disco, el proceso), nada de lo que corre dentro puede avisar.
 * El vigilante de la base del backend (`lib/vigiaBase`) cubre la base; este,
 * todo lo demás.
 *
 * Cada 5 minutos pide cada dirección. Si falla, la vuelve a pedir hasta 3 veces,
 * con 25 s de espera entre intentos, para no despertar a nadie por un parpadeo
 * de red: una caída se confirma entre 75 y 115 s después del primer fallo. Si se
 * recupera antes no avisa, pero queda en los registros del Worker. El estado de
 * cada una se guarda en KV para avisar tres cosas, y solo esas:
 *
 *  · que se cayó (prioridad máxima);
 *  · que sigue caída, una vez cada 30 minutos;
 *  · que volvió, y cuánto estuvo fuera.
 *
 * Secreto: NTFY_TOPIC_PROGRAMADOR (el tópico del programador: una caída no es
 * cosa del administrador). Si no está, NTFY_TOPIC. Opcional: NTFY_URL.
 */

const OBJETIVOS = [
  { clave: 'api', nombre: 'La API', url: 'https://api.acostaresearch.com/api/v1/health' },
  { clave: 'web', nombre: 'La web', url: 'https://acostaresearch.com/' },
];

const TIEMPO_LIMITE_MS = 10_000;
const REINTENTO_MS = 25_000;
const REINTENTOS = 3;
const REPETIR_AVISO_MS = 30 * 60 * 1000;

async function responde(url) {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
      headers: { 'User-Agent': 'acosta-vigia-externo' },
      cf: { cacheTtl: 0 },
    });
    return r.ok ? null : `respondió ${r.status}`;
  } catch (error) {
    return error?.name === 'TimeoutError' ? 'no respondió en 10 s' : 'no se pudo conectar';
  }
}

async function comprobar({ clave, url }) {
  const fallos = [];
  for (let intento = 0; intento <= REINTENTOS; intento += 1) {
    if (intento > 0) await new Promise((r) => setTimeout(r, REINTENTO_MS));
    const fallo = await responde(url);
    if (!fallo) {
      if (fallos.length) console.warn('vigía: fallo pasajero', { objetivo: clave, fallos });
      return null;
    }
    fallos.push(fallo);
  }
  return fallos.at(-1);
}

async function avisar(env, { titulo, mensaje, prioridad, etiquetas }) {
  const topico = env.NTFY_TOPIC_PROGRAMADOR || env.NTFY_TOPIC;
  if (!topico) {
    console.error('ntfy: aviso fallido', { status: null, cuerpo: '', motivo: 'falta el tópico configurado' });
    return false;
  }
  let respuesta;
  try {
    respuesta = await fetch(env.NTFY_URL || 'https://ntfy.sh', {
      method: 'POST',
      signal: AbortSignal.timeout(TIEMPO_LIMITE_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: topico, title: titulo, message: mensaje, priority: prioridad, tags: etiquetas }),
    });
    if (respuesta.ok) return true;
    // ntfy puede devolver el tópico en el error: ocultarlo antes de recortar.
    const cuerpo = (await respuesta.text())
      .split(topico).join('[oculto]')
      .split(encodeURIComponent(topico)).join('[oculto]')
      .slice(0, 300);
    console.error('ntfy: aviso rechazado', { status: respuesta.status, cuerpo });
  } catch {
    // La excepción puede contener la URL o el tópico; no imprimirla.
    console.error('ntfy: aviso fallido', { status: respuesta?.status ?? null, cuerpo: '', motivo: 'error de red o lectura' });
  }
  return false;
}

const minutos = (ms) => Math.max(1, Math.round(ms / 60000));

async function vigilar(objetivo, env, ahora) {
  const fallo = await comprobar(objetivo);
  const guardado = await env.ESTADO.get(objetivo.clave, { type: 'json', cacheTtl: 30 });

  // Los estados anteriores sin «avisado» se consideran ya notificados.
  if (fallo && (!guardado || guardado.avisado === false)) {
    const estado = guardado || { desde: ahora, aviso: null };
    const avisado = await avisar(env, {
      titulo: `${objetivo.nombre} está caída`,
      mensaje: `${objetivo.url} ${fallo}. Mira el servidor: ssh acosta, journalctl -u acostaresearch -n 50`,
      prioridad: 5,
      etiquetas: ['rotating_light'],
    });
    await env.ESTADO.put(objetivo.clave, JSON.stringify({
      ...estado, avisado, aviso: avisado ? ahora : estado.aviso,
    }));
    console.log('vigía: caída', { objetivo: objetivo.clave, duracionMs: ahora - estado.desde, avisado });
  } else if (fallo && ahora - guardado.aviso >= REPETIR_AVISO_MS) {
    const avisado = await avisar(env, {
      titulo: `${objetivo.nombre} sigue caída`,
      mensaje: `Lleva ${minutos(ahora - guardado.desde)} min sin responder (${fallo}).`,
      prioridad: 5,
      etiquetas: ['rotating_light'],
    });
    if (avisado) {
      await env.ESTADO.put(objetivo.clave, JSON.stringify({ ...guardado, avisado: true, aviso: ahora }));
    }
    console.log('vigía: sigue caída', { objetivo: objetivo.clave, duracionMs: ahora - guardado.desde, avisado });
  } else if (!fallo && guardado) {
    const avisado = await avisar(env, {
      titulo: `${objetivo.nombre} volvió`,
      mensaje: `Estuvo ${minutos(ahora - guardado.desde)} min sin responder y volvió.`,
      prioridad: 3,
      etiquetas: ['white_check_mark'],
    });
    if (avisado) await env.ESTADO.delete(objetivo.clave);
    console.log('vigía: volvió', { objetivo: objetivo.clave, duracionMs: ahora - guardado.desde, avisado });
  }
}

export default {
  async scheduled(_evento, env, ctx) {
    const ahora = Date.now();
    ctx.waitUntil(Promise.all(OBJETIVOS.map((o) => vigilar(o, env, ahora))));
  },

  // Para comprobar a mano que el Worker está vivo; no expone nada.
  async fetch() {
    return new Response('vigía externo de Acosta Research: activo\n', { headers: { 'Content-Type': 'text/plain' } });
  },
};
