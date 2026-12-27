'use strict';

// Qué se dice en el video del post comentado (27-dic-2026), para que el bot conteste según el
// video y no solo según el texto de la publicación. Se transcribe con Whisper de Groq una vez por
// post y queda en SocialPublicacion. Si algo falla, devuelve '' y el bot responde como antes.
// https://console.groq.com/docs/speech-to-text
const GROQ_AUDIO = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MAX_BYTES = 24 * 1024 * 1024; // el plan gratuito de Groq acepta archivos de hasta 25 MB
const MAX_SEGUNDOS = 600; // reels y videos cortos; un Live entero no
const MAX_TEXTO = 2500; // las instrucciones van a Groq, con tope de tokens por minuto en el plan gratuito
const REINTENTO_MS = 3600000;
const MAX_INTENTOS = 3;
const POST = /^\d+(?:_\d+)?$/;

async function transcribir(url, { clave, modelo = 'whisper-large-v3-turbo', fetchImpl = fetch, timeoutMs = 90000 }) {
  const video = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
  if (!video.ok) throw new Error(`Meta no entregó el video (HTTP ${video.status}).`);
  const form = new FormData();
  form.append('model', modelo);
  form.append('language', 'es');
  form.append('response_format', 'json');
  form.append('temperature', '0');
  // Si pesa más de lo que admite como archivo, Groq lo baja por su cuenta desde la dirección de Meta.
  if (Number(video.headers.get('content-length')) > MAX_BYTES) {
    await video.body?.cancel();
    form.append('url', url);
  } else {
    const bytes = await video.arrayBuffer();
    if (bytes.byteLength > MAX_BYTES) form.append('url', url);
    else form.append('file', new Blob([bytes], { type: 'video/mp4' }), 'video.mp4');
  }
  const response = await fetchImpl(GROQ_AUDIO, {
    method: 'POST', headers: { Authorization: `Bearer ${clave}` }, body: form, signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || `Groq no transcribió el video (HTTP ${response.status}).`);
  return String(body?.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXTO);
}

function crearTranscripciones({ db, transport, clave, modelo, fetchImpl = fetch, ahora = () => new Date(), log = () => {} }) {
  // Lo guardado de un post, sin llamar a nadie: para la conversación de Messenger que sigue al comentario.
  async function guardado(postId) {
    if (!POST.test(String(postId || ''))) return null;
    const p = await db.socialPublicacion.findUnique({ where: { postId } });
    return p ? { publicacion: p.texto || '', video: p.transcripcion || '' } : null;
  }

  // Transcribe el video del post la primera vez; después devuelve lo guardado. Un error se reintenta
  // pasada una hora, hasta 3 veces, para no gastar el cupo de Groq en un video que no se puede leer.
  async function delPost(postId, config, publicacion = '') {
    if (!clave || !POST.test(String(postId || ''))) return '';
    const previo = await db.socialPublicacion.findUnique({ where: { postId } });
    if (previo && (previo.estado !== 'ERROR' || previo.intentos >= MAX_INTENTOS || ahora() - new Date(previo.updatedAt) < REINTENTO_MS)) {
      return previo.transcripcion || '';
    }
    let estado = 'SIN_VIDEO';
    let transcripcion = '';
    let error = null;
    try {
      const video = await transport.videoDelPost(postId, config);
      if (video && video.segundos > MAX_SEGUNDOS) estado = 'LARGO';
      else if (video) {
        transcripcion = await transcribir(video.url, { clave, modelo, fetchImpl });
        estado = 'LISTO';
      }
    } catch (e) {
      estado = 'ERROR';
      error = String(e?.message || e).slice(0, 300);
      log({ codigo: 'SOCIAL_VIDEO', postId, status: e?.status, metaCode: e?.code }, 'No se pudo transcribir el video de la publicación');
    }
    const datos = { texto: String(publicacion).slice(0, 1500), transcripcion, estado, error, intentos: (previo?.intentos || 0) + 1 };
    await db.socialPublicacion.upsert({ where: { postId }, update: datos, create: { postId, ...datos } });
    return transcripcion;
  }

  return { delPost, guardado };
}

module.exports = { crearTranscripciones, transcribir, MAX_SEGUNDOS };
