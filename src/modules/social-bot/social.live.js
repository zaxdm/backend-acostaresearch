'use strict';

// La base compartida es el bus entre procesos: no depende de que webhook, worker y SSE
// coincidan en el mismo proceso. Un solo lector por proceso, únicamente con paneles abiertos.
function crearCanal({ db, logger, intervaloMs = 1000, latidoMs = 25000, vidaMs = 240000, ahora = () => new Date() }) {
  const clientes = new Set();
  let timer, ocupado = false, desde = ahora();
  let vistos = new Map();
  function escribir(res, contenido) {
    if (!res.write(contenido)) res.end(); // Un cliente lento reconecta; no acumular memoria.
  }
  async function comprobar() {
    if (ocupado || !clientes.size) return;
    ocupado = true;
    const hasta = ahora();
    try {
      const where = { updatedAt: { gte: desde, lte: hasta } };
      const [conversaciones, trabajos] = await Promise.all([
        db.socialConversacion.findMany({ where, select: { id: true, updatedAt: true, nombre: true, humano: true, noLeidos: true, ultimoMensajeAt: true, resultado: true } }),
        db.socialTrabajo.findMany({ where, select: { id: true, conversacionId: true, updatedAt: true, estado: true, respuesta: true, metaId: true } }),
      ]);
      const siguientes = new Map(), cambios = new Set();
      for (const [tipo, filas] of [['c', conversaciones], ['t', trabajos]]) for (const fila of filas) {
        const clave = tipo + fila.id, firma = JSON.stringify(fila);
        siguientes.set(clave, firma);
        if (vistos.get(clave) !== firma) cambios.add(fila.conversacionId || fila.id);
      }
      for (const id of cambios) for (const res of clientes) escribir(res, `event: conversacion\ndata: ${JSON.stringify({ id })}\n\n`);
      // Solapamiento para transacciones que comenzaron antes del último corte y confirman después.
      desde = new Date(hasta.getTime() - 30000);
      vistos = siguientes;
    } catch (error) {
      logger.warn({ codigo: 'SOCIAL_LIVE', error: error.message }, 'Canal del panel interrumpido');
      for (const res of clientes) res.end(); // Activa el respaldo y la reconexión del panel.
    } finally { ocupado = false; }
  }
  function conectar(req, res) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    if (!clientes.size) { desde = new Date(ahora().getTime() - 30000); vistos.clear(); }
    clientes.add(res);
    if (!timer) timer = setInterval(comprobar, intervaloMs);
    const latido = setInterval(() => escribir(res, ': latido\n\n'), latidoMs);
    // Reautenticar periódicamente por la ruta protegida, también tras revocar una sesión.
    const caduca = setTimeout(() => res.end(), vidaMs);
    res.on('close', () => {
      clearInterval(latido); clearTimeout(caduca); clientes.delete(res);
      if (!clientes.size) { clearInterval(timer); timer = undefined; vistos.clear(); }
    });
    escribir(res, 'event: conectado\ndata: {}\n\n');
  }
  return { conectar, comprobar };
}
module.exports = { crearCanal };
