'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { solicitaPrueba } = require('./social.schema');
const { nombrePerfil } = require('./social.inbox');
const hash = (...p) => createHash('sha256').update(JSON.stringify(p)).digest('hex');
const TERMINADOS = ['ENVIADO', 'HUMANO', 'ERROR', 'INCIERTO', 'IGNORADO'];
const ACTIVOS = ['PENDIENTE', 'PROCESANDO', 'LISTO', 'ENVIANDO'];
const ventana = (fecha, ahora) => fecha && new Date(fecha) <= ahora && ahora - new Date(fecha) < 86400000;
const TURNO_EQUIPO_MS = 2 * 3600000;
const ESPERA_RAFAGA_MS = 20000;
const MAX_RAFAGA_MS = 90000;
// Responder a un comentario (en público o con la respuesta privada) no depende de la ventana de 24 h, sino de los 7 días del comentario.
const sobreComentario = (e) => e.tipo === 'comentario' || e.tipo === 'respuesta_privada';
const { avisoFijo } = require('./social.text');
// ¿Ya le llegó por privado la información de otro comentario suyo? Entonces solo el aviso público.
const yaTienePrivado = (trabajos, id) => trabajos.some((x) => x.id !== id && (
  (x.autor === 'CLIENTE' && x.evento?.tipo === 'comentario' && x.respuesta) || x.evento?.tipo === 'respuesta_privada'));
function limitarTexto(texto, canal) {
  const limite = { facebook: 2000, instagram: 1000, whatsapp: 4000 }[canal] || 1000;
  const tamano = (t) => canal === 'instagram' ? Buffer.byteLength(t, 'utf8') : t.length;
  if (tamano(texto) <= limite) return texto;
  const enlaces = texto.match(/https?:\/\/\S+/g) || [];
  const pie = enlaces[0] && tamano(enlaces[0]) < limite / 2 ? `\n${enlaces[0]}` : '';
  const cuerpo = texto.replace(/https?:\/\/\S+/g, '').trim();
  let corto = '';
  for (const letra of cuerpo) {
    if (tamano(corto + letra + '…' + pie) > limite) break;
    corto += letra;
  }
  return corto.trimEnd() + '…' + pie;
}

/** Cola persistente. Solo reintenta envíos rechazados de forma inequívoca.
 * Un envío interrumpido tras llamar a Meta queda INCIERTO para revisión humana.
 */
function crearWorker({ db, engine, transport, config, ahora = () => new Date(), notificar = async () => {}, esperaMs = ESPERA_RAFAGA_MS, transcripciones = null }) {
  // Lo que se dice en el video del post (27-dic-2026). Nunca bloquea: sin video, el bot responde como antes.
  async function contextoVideo(c, e, publicacion, comentarioDelCliente) {
    if (!transcripciones || e.canal !== 'facebook') return {};
    try {
      if (comentarioDelCliente) {
        const video = await transcripciones.delPost(e.postId, config(e.canal), publicacion);
        return video ? { video } : {};
      }
      if (e.tipo !== 'privado' || !c.publicacionId) return {};
      const p = await transcripciones.guardado(c.publicacionId);
      return p ? { ...(p.publicacion ? { publicacion: p.publicacion } : {}), ...(p.video ? { video: p.video } : {}) } : {};
    } catch {
      return {};
    }
  }

  async function recibir(eventos) {
    for (const e of eventos) {
      const clave = hash(e.canal, e.cuenta, e.evento);
      if (await db.socialTrabajo.findUnique({ where: { clave } })) continue;
      try {
        await db.$transaction(async (tx) => {
          const identidad = hash(e.canal, e.cuenta, e.contacto);
          let c = await tx.socialConversacion.upsert({
            where: { clave: identidad }, update: {},
            // `previo`: la respuesta privada a su comentario (sondeo de Messenger), para que el bot sepa qué se le dijo.
            create: { clave: identidad, canal: e.canal, cuenta: e.cuenta, contacto: e.contacto, nombre: !e.eco ? nombrePerfil(e.nombre) : '', historial: e.previo ? [{ rol: 'asistente', texto: String(e.previo).slice(0, 4000) }] : [] },
          });
          // El Messenger que sigue a un comentario: la respuesta privada es el envío del trabajo de ese
          // comentario (mismo ID de Meta o mismo texto), y su evento dice de qué post viene.
          let publicacionId;
          if (transcripciones && e.previo && !c.publicacionId) {
            const origen = (e.previoId && await tx.socialTrabajo.findFirst({ where: { metaId: e.previoId, autor: 'CLIENTE' } }))
              || await tx.socialTrabajo.findFirst({ where: { respuesta: String(e.previo).slice(0, 4000), autor: 'CLIENTE' }, orderBy: [{ createdAt: 'desc' }] });
            if (/^\d+(?:_\d+)?$/.test(String(origen?.evento?.postId || ''))) publicacionId = origen.evento.postId;
          }
          // Serializa recepción y reclamación en la misma fila antes de buscar la ráfaga.
          c = await tx.socialConversacion.update({ where: { id: c.id }, data: { ultimoMensajeAt: ahora(), ...(publicacionId ? { publicacionId } : {}) } });
          // El eco de un envío propio no debe pausar el bot. Puede llegar antes de guardar su ID.
          const propio = e.eco && await tx.socialTrabajo.findFirst({ where: {
            conversacionId: c.id, OR: [{ metaId: e.evento }, { estado: 'ENVIANDO', OR: [{ respuesta: e.texto }, { autor: 'ADMIN', texto: e.texto }] }],
          } });
          let evento = e;
          let proximoAt = ahora();
          if (!e.eco && e.tipo === 'privado' && !c.humano) {
            // Solo se agrupan trabajos nuevos: nunca un reintento ni una respuesta ya preparada.
            const [anterior] = await tx.socialTrabajo.findMany({ where: {
              conversacionId: c.id, autor: 'CLIENTE', estado: 'PENDIENTE', intentos: 0, respuesta: null, revision: c.revision,
            }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 });
            const rafaga = anterior?.evento?.tipo === 'privado' && anterior.evento.rafaga;
            const continuar = rafaga && ahora().getTime() < rafaga.desde + MAX_RAFAGA_MS;
            const desde = continuar ? rafaga.desde : ahora().getTime();
            const mensajes = [...(continuar ? rafaga.mensajes : []), { texto: e.texto || '', ...(e.adjunto ? { adjunto: e.adjunto } : {}) }];
            evento = { ...e, rafaga: { desde, mensajes } };
            proximoAt = new Date(Math.min(ahora().getTime() + esperaMs, desde + MAX_RAFAGA_MS));
            if (continuar) await tx.socialTrabajo.update({ where: { id: anterior.id }, data: { estado: 'IGNORADO' } });
          }
          await tx.socialTrabajo.create({ data: {
            clave, conversacionId: c.id, autor: e.eco ? 'ADMIN' : 'CLIENTE',
            texto: ((e.adjunto && e.texto ? `${e.adjunto}\n${e.texto}` : e.texto || e.adjunto) || '(Adjunto no procesado)').slice(0, 4000), evento, proximoAt,
            estado: propio ? 'IGNORADO' : e.eco ? 'ENVIADO' : 'PENDIENTE',
            metaId: e.eco ? e.evento : null, revision: c.revision,
          } });
          if (propio) return;
          const fecha = new Date(e.timestamp);
          const mensajeAt = !Number.isNaN(fecha.getTime()) && fecha < ahora() ? fecha : ahora();
          c = await tx.socialConversacion.update({ where: { id: c.id }, data: {
            ...(!e.eco && nombrePerfil(e.nombre) ? { nombre: nombrePerfil(e.nombre) } : {}),
            ultimoMensajeAt: ahora(),
            ...(!e.eco ? { noLeidos: { increment: 1 } } : {}),
            ...(!e.eco && e.tipo === 'privado' && (!c.ultimoDelClienteAt || mensajeAt > c.ultimoDelClienteAt) ? { ultimoDelClienteAt: mensajeAt } : {}),
            // Un eco humano es alguien del equipo escribiendo desde la app de Meta: su turno dura 2 horas.
            ...(e.eco ? { humano: true, humanoHasta: c.humanoHasta && new Date(c.humanoHasta).getUTCFullYear() >= 2099 ? c.humanoHasta : new Date(ahora().getTime() + TURNO_EQUIPO_MS), revision: { increment: 1 }, lease: null, busyUntil: null,
              historial: [...c.historial, { rol: 'asistente', texto: e.texto || (e.adjunto ? `(El equipo envió: ${e.adjunto})` : '(Adjunto enviado por el equipo)') }].slice(-20),
            } : {}),
          } });
          await notificar(tx, c, e, clave);
        // Tras esperar el bloqueo hay que leer los mensajes que otra recepción acaba de confirmar.
        }, { isolationLevel: 'ReadCommitted' });
      } catch (error) {
        // Un choque en el alta de conversación puede ser de OTRO mensaje.
        // Solo confirmar un duplicado si este evento concreto ya está persistido.
        if (error.code !== 'P2002' || !await db.socialTrabajo.findUnique({ where: { clave } })) throw error;
      }
    }
  }

  async function recuperar() {
    const vencidas = await db.socialConversacion.findMany({ where: { queueUntil: { lt: ahora() } }, take: 20 });
    for (const c of vencidas) {
      await db.$transaction(async (tx) => {
        const tomada = await tx.socialConversacion.updateMany({
          where: { id: c.id, queueLease: c.queueLease, queueUntil: { lt: ahora() } },
          data: { queueLease: null, queueUntil: null },
        });
        if (!tomada.count) return;
        const inciertos = await tx.socialTrabajo.updateMany({
          where: { conversacionId: c.id, estado: 'ENVIANDO' },
          data: { estado: 'INCIERTO', error: 'Envío interrumpido: verifica en Meta antes de volver a responder.' },
        });
        await tx.socialTrabajo.updateMany({ where: { conversacionId: c.id, estado: 'PROCESANDO' }, data: { estado: 'PENDIENTE', proximoAt: ahora() } });
        if (inciertos.count) await tx.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: null, revision: { increment: 1 } } });
      });
    }
  }

  async function reclamar(t) {
    return db.$transaction(async (tx) => {
      const anterior = await tx.socialTrabajo.findFirst({ where: {
        conversacionId: t.conversacionId, estado: { in: ACTIVOS },
        OR: [{ createdAt: { lt: t.createdAt } }, { createdAt: t.createdAt, id: { lt: t.id } }],
      } });
      if (anterior) return null;
      const lease = randomUUID();
      const lock = await tx.socialConversacion.updateMany({
        where: { id: t.conversacionId, OR: [{ queueUntil: null }, { queueUntil: { lt: ahora() } }] },
        data: { queueLease: lease, queueUntil: new Date(ahora().getTime() + 240000) },
      });
      if (!lock.count) return null;
      const trabajo = await tx.socialTrabajo.updateMany({
        where: { id: t.id, estado: t.estado, proximoAt: { lte: ahora() } },
        data: { estado: t.estado === 'LISTO' ? 'LISTO' : 'PROCESANDO', intentos: { increment: 1 } },
      });
      if (!trabajo.count) {
        await tx.socialConversacion.updateMany({ where: { id: t.conversacionId, queueLease: lease }, data: { queueLease: null, queueUntil: null } });
        return null;
      }
      return { lease, c: await tx.socialConversacion.findUnique({ where: { id: t.conversacionId } }) };
    });
  }

  // Quien escribe después de un mensaje del equipo vuelve al bot pasado el turno de 2 h (decisión del
  // usuario, 11-dic-2026); los que escriben como conocidos los deriva la IA con [[PERSONA]].
  async function conocido(e) {
    return e.canal === 'whatsapp' && Boolean(await db.socialContactoGuardado.findUnique({ where: { cuenta_contacto: { cuenta: e.cuenta, contacto: e.contacto } } }));
  }
  // Altas y bajas de la agenda del WhatsApp Business.
  async function contactos(lista) {
    for (const x of lista) {
      const where = { cuenta_contacto: { cuenta: x.cuenta, contacto: x.contacto } };
      if (x.quitar) await db.socialContactoGuardado.deleteMany({ where: { cuenta: x.cuenta, contacto: x.contacto } });
      else await db.socialContactoGuardado.upsert({ where, update: { nombre: x.nombre }, create: { cuenta: x.cuenta, contacto: x.contacto, nombre: x.nombre } });
    }
    return lista.length;
  }

  async function procesar(t, lock) {
    let enviando = false;
    let historialGuardado = false;
    const guardar = (data, comprobarRevision = false, turno = null) => db.$transaction(async (tx) => {
      // Todo cambio del trabajo comprueba y renueva la propiedad bajo el mismo bloqueo de BD.
      const propio = await tx.socialConversacion.updateMany({
        where: { id: t.conversacionId, queueLease: lock.lease, queueUntil: { gt: ahora() }, ...(comprobarRevision ? { revision: lock.c.revision } : {}) },
        data: { queueUntil: new Date(ahora().getTime() + 240000) },
      });
      if (!propio.count) return false;
      await tx.socialTrabajo.update({ where: { id: t.id }, data });
      if (turno) {
        const actual = await tx.socialConversacion.findUnique({ where: { id: t.conversacionId } });
        await tx.socialConversacion.update({ where: { id: t.conversacionId }, data: { historial: [...actual.historial, ...(Array.isArray(turno) ? turno : [turno])].slice(-20) } });
      }
      return true;
    });
    const finalizar = async (_t, estado, error = null) => {
      const turno = estado === 'HUMANO' && !historialGuardado && !t.evento.rafaga?.historialIncluido && t.autor === 'CLIENTE' && t.evento.tipo === 'privado'
        ? (t.evento.rafaga?.mensajes || [{ texto: t.texto }]).map((m) => ({ rol: 'usuario', texto: [m.adjunto, m.texto].filter(Boolean).join('\n') })) : null;
      const terminado = await guardar({ estado, error,
        ...(turno && t.evento.rafaga ? { evento: { ...t.evento, rafaga: { ...t.evento.rafaga, historialIncluido: true } } } : {}),
      }, false, turno);
      if (terminado && estado === 'HUMANO') await db.socialConversacion.updateMany({ where: { id: t.conversacionId, queueLease: lock.lease }, data: { humano: true } });
      return terminado;
    };
    try {
      let c = lock.c;
      const e = t.evento;
      if (t.autor !== 'ADMIN' && c.humano && t.estado !== 'LISTO') return await finalizar(t, 'HUMANO');
      if (t.autor !== 'ADMIN' && t.revision !== c.revision) return await finalizar(t, 'IGNORADO', 'La conversación cambió de responsable.');
      if (t.autor === 'ADMIN' && t.revision !== c.revision) return await finalizar(t, 'IGNORADO', 'Otra intervención sustituyó este mensaje pendiente.');
      if (!sobreComentario(e) && !ventana(c.ultimoDelClienteAt, ahora())) return await finalizar(t, 'HUMANO', 'La ventana de respuesta de 24 horas está cerrada.');
      if (sobreComentario(e) && ahora() - new Date(e.timestamp) > 7 * 86400000) return await finalizar(t, 'IGNORADO', 'Comentario antiguo.');
      // Un comentario del cliente se contesta por privado (Meta admite una respuesta privada por comentario)
      // y con un aviso público corto. Si ya recibió la información antes, solo el aviso.
      const comentarioDelCliente = t.autor === 'CLIENTE' && e.tipo === 'comentario';
      const soloAviso = comentarioDelCliente && !t.respuesta && yaTienePrivado(
        await db.socialTrabajo.findMany({ where: { conversacionId: c.id, estado: { in: ['ENVIADO', 'ENVIANDO', 'INCIERTO'] } } }), t.id);
      let texto = t.respuesta || (t.autor === 'ADMIN' ? t.texto : '');
      // La IA redacta el comentario público junto con el privado; se guarda en el evento por si hay que reintentar.
      let aviso = e.avisoPublico || '';
      if (!texto && !soloAviso) {
        if (!e.texto || e.adjunto || e.rafaga?.mensajes.some((m) => m.adjunto || !m.texto)) {
          await db.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: null } });
          return await finalizar(t, 'HUMANO', 'Adjunto: necesita atención del equipo.');
        }
        // A quien está en la agenda del 923 el bot no le responde: queda con el equipo y no vuelve sola (11-dic-2026).
        if (t.autor === 'CLIENTE' && e.tipo === 'privado' && await conocido(e)) {
          await db.socialConversacion.update({ where: { id: c.id }, data: { humano: true, humanoHasta: null } });
          return await finalizar(t, 'HUMANO', 'Contacto guardado en la agenda: el bot no responde.');
        }
        const publicacion = comentarioDelCliente && transport.publicacion ? await transport.publicacion(e, config(e.canal)) : '';
        const deVideo = await contextoVideo(c, e, publicacion, comentarioDelCliente);
        const r = await engine.atender({ ...e, ...deVideo, ...(publicacion ? { publicacion } : {}), accion: e.tipo === 'privado' && solicitaPrueba(e.texto) ? 'prueba' : 'responder' });
        historialGuardado = r.historialGuardado === true;
        if (!r.texto) return await finalizar(t, r.humano || r.estado === 'apagado' ? 'HUMANO' : 'IGNORADO');
        if (comentarioDelCliente && r.humano) return await finalizar(t, 'HUMANO', 'Comentario para revisar por el equipo.');
        texto = r.texto;
        texto = limitarTexto(texto, e.canal);
        if (comentarioDelCliente && r.publico) aviso = r.publico;
        if (!await guardar({ respuesta: texto, estado: 'LISTO', ...(aviso && !e.avisoPublico ? { evento: { ...e, avisoPublico: aviso } } : {}) })) return;
      }
      // Pausar durante la generación invalida la respuesta; el motor puede derivar sin cambiar revisión.
      c = await db.socialConversacion.findUnique({ where: { id: c.id } });
      if (c.queueLease !== lock.lease || c.revision !== lock.c.revision) return await finalizar(t, 'IGNORADO', 'Intervino una persona antes del envío.');
      if (t.autor === 'CLIENTE' && texto.includes('/prueba/')) {
        const prueba = await db.socialPrueba.findUnique({ where: { contacto: c.clave } });
        if (!prueba || prueba.expiresAt <= ahora()) return await finalizar(t, 'HUMANO', 'La prueba venció mientras el envío estaba pendiente. Necesita revisión del equipo.');
      }
      if (!sobreComentario(e) && !ventana(c.ultimoDelClienteAt, ahora())) return await finalizar(t, 'HUMANO', 'La ventana de respuesta se cerró antes del envío.');
      if (!await guardar({ estado: 'ENVIANDO' }, true)) return;
      enviando = true;
      let metaId;
      let avisoFallido = false;
      if (comentarioDelCliente) {
        const publico = aviso || avisoFijo(e);
        if (texto) metaId = await transport.enviar({ ...e, tipo: 'respuesta_privada' }, texto, config(e.canal));
        if (texto) {
          // Lo importante ya salió por privado: un fallo del aviso público no lo vuelve incierto.
          try { await transport.enviar(e, publico, config(e.canal)); } catch { avisoFallido = true; }
        } else {
          metaId = await transport.enviar(e, publico, config(e.canal));
        }
      } else {
        metaId = await transport.enviar(e, texto, config(e.canal));
      }
      await guardar({ estado: 'ENVIADO', metaId, error: avisoFallido ? 'Se envió por privado; el aviso público no se pudo publicar.' : null }, false, t.autor === 'ADMIN' ? { rol: 'asistente', texto } : null);
      await db.socialConversacion.updateMany({ where: { id: c.id, queueLease: lock.lease }, data: { ultimoMensajeAt: ahora() } });
    } catch (error) {
      const intentos = t.intentos + 1;
      // Solo los rechazos explícitos de Meta se pueden repetir tras iniciar el envío.
      const incierto = enviando && error.ambiguo !== false;
      const reintentar = !incierto && !error.permanente && intentos < 4;
      if (reintentar) {
        await guardar({
          estado: enviando ? 'LISTO' : 'PENDIENTE', proximoAt: new Date(ahora().getTime() + 30000 * (2 ** (intentos - 1))),
          error: 'Servicio temporalmente no disponible; reintento programado.',
        });
      } else {
        const terminado = await finalizar(t, incierto ? 'INCIERTO' : 'ERROR', incierto ? 'Meta puede haber enviado el mensaje. Revisa la conversación antes de responder.' : 'No se pudo procesar. Revisa configuración y atiende la conversación.');
        if (terminado) await db.socialConversacion.updateMany({ where: { id: t.conversacionId, queueLease: lock.lease }, data: { humano: true, humanoHasta: null, revision: { increment: 1 } } });
      }
    } finally {
      await db.socialConversacion.updateMany({ where: { id: t.conversacionId, queueLease: lock.lease }, data: { queueLease: null, queueUntil: null } });
    }
  }

  /**
   * Devuelve al bot las conversaciones cuyo turno del equipo venció (2 h sin que nadie del equipo
   * escriba). Si el cliente dejó un mensaje privado sin contestar en ese rato, el bot lo responde.
   */
  async function devolverAlBot() {
    const vencidas = await db.socialConversacion.findMany({ where: { humano: true, humanoHasta: { lt: ahora() } }, take: 20 });
    for (const c of vencidas) {
      await db.$transaction(async (tx) => {
        const devuelta = await tx.socialConversacion.updateMany({
          where: { id: c.id, humano: true, humanoHasta: { lt: ahora() } },
          data: { humano: false, humanoHasta: null, revision: { increment: 1 }, lease: null, busyUntil: null },
        });
        if (!devuelta.count) return;
        const ultimo = (await tx.socialTrabajo.findMany({ where: { conversacionId: c.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 }))[0];
        if (ultimo && ultimo.autor === 'CLIENTE' && ultimo.estado === 'HUMANO' && ultimo.evento?.tipo === 'privado' && ventana(c.ultimoDelClienteAt, ahora())) {
          await tx.socialTrabajo.update({ where: { id: ultimo.id }, data: { estado: 'PENDIENTE', revision: c.revision + 1, proximoAt: ahora(), error: null, respuesta: null } });
        }
      });
    }
  }

  let ocupado = false;
  async function pasar() {
    if (ocupado) return;
    ocupado = true;
    try {
      await recuperar();
      await devolverAlBot();
      const trabajos = await db.socialTrabajo.findMany({ where: { estado: { in: ['PENDIENTE', 'LISTO'] }, proximoAt: { lte: ahora() } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20 });
      for (const t of trabajos) {
        const lock = await reclamar(t);
        if (lock) await procesar(t, lock);
      }
    } finally { ocupado = false; }
  }
  return { recibir, pasar, recuperar, procesar, reclamar, devolverAlBot, contactos };
}
module.exports = { crearWorker, ventana, TERMINADOS, limitarTexto };
