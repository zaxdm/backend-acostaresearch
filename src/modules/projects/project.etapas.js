'use strict';

/**
 * Qué deja cada etapa, y qué necesita de las anteriores.
 *
 * EL PROBLEMA QUE RESUELVE
 * ------------------------
 * La memoria del proyecto ya guarda un resumen en prosa de cada capítulo, y eso
 * basta para que el asistente no pregunte dos veces lo mismo. Lo que no basta es
 * para RESPONDER: «¿cuáles son los objetivos específicos?» sale de releer un
 * párrafo e interpretarlo, y dos asistentes distintos lo interpretan distinto.
 * Con los campos separados, el objetivo específico número dos es el número dos.
 *
 * Y sobre todo permite avisar. Un tesista que empieza metodología sin haber
 * fijado su población va a redactar un capítulo III que no cuadra con el I, y
 * hoy nadie se lo dice hasta que se lo dice su asesor.
 *
 * ESTO ES UN REGISTRO, NO CÓDIGO
 * ------------------------------
 * Añadir una etapa es añadir una entrada aquí. Se empieza por las dos primeras
 * del método de tesis a propósito: es el salto más corto, el que más se repite,
 * y si el planteamiento no funciona ahí no va a funcionar en las diez. Las
 * etapas que no aparecen siguen guardando su resumen en prosa como hasta ahora.
 */

/** Cuánto se admite en un campo suelto y en una lista. */
const MAXIMO_TEXTO = 600;
const MAXIMO_POR_LISTA = 8;

/**
 * Las cifras de un análisis llevan su propio máximo.
 *
 * Ocho está bien para objetivos o hipótesis, que en una tesis rara vez pasan de
 * cinco. Pero un capítulo de resultados trae fácilmente cuarenta cifras entre
 * alfas, normalidad, correlación, pruebas por grupo y tamaños del efecto, y con
 * ocho se guardaban las ocho primeras y el resto se perdía EN SILENCIO: el
 * asistente creía haberlo guardado todo y el repaso marcaba después como
 * inventadas cifras que salían del análisis. Se vio así, en uso real: 37
 * cifras mandadas, 8 guardadas, y ningún aviso.
 *
 * Y 120 se quedaba corto para un modelo de ecuaciones estructurales: 26 cargas,
 * fiabilidad y validez por constructo, rutas con su IC, f², R² y PLSpredict
 * agotaron el tope y Claude tuvo que elegir qué cifras guardar (E2E del
 * 7-nov-2026). Cada una ocupa unos 50 caracteres: 400 sigue siendo poco.
 */
const MAXIMO_CIFRAS = 400;

/**
 * Los números que devolvió el análisis, tal cual.
 *
 * De aquí sale la comprobación de que ninguna cifra del capítulo de resultados
 * se haya escrito sola. Ver `project.cifras`. Va aparte porque lo usan dos
 * capítulos: el de resultados de la tesis y el del artículo.
 */
const CIFRAS_OBTENIDAS = {
  titulo: 'Cifras obtenidas',
  lista: true,
  maximo: MAXIMO_CIFRAS,
  pista:
    'Un número por línea, con su etiqueta y tal como lo devolvió el análisis: ' +
    '«alfa de Cronbach = 0.87», «R2 = 0.4231», «p = 0.003».',
};

const ETAPAS = {
  'tema-y-delimitacion': {
    campos: {
      tema: {
        titulo: 'Tema delimitado',
        pista: 'El tema con su recorte, no el área general.',
      },
      poblacion: {
        titulo: 'Población',
        pista: 'A quién se estudia: «estudiantes de primer ciclo de universidades públicas de Lima».',
      },
      ambito: {
        titulo: 'Ámbito',
        pista: 'Dónde. Ciudad, institución o región.',
      },
      periodo: {
        titulo: 'Periodo',
        pista: 'Los años que abarca el estudio.',
      },
    },
    necesita: [],
  },

  'problema-y-objetivos': {
    campos: {
      problemaGeneral: {
        titulo: 'Problema general',
        pista: 'La pregunta de investigación, en interrogativa.',
      },
      objetivoGeneral: {
        titulo: 'Objetivo general',
        pista: 'Empieza por un verbo en infinitivo.',
      },
      objetivosEspecificos: {
        titulo: 'Objetivos específicos',
        lista: true,
        pista: 'Uno por línea. Suelen ser entre dos y cuatro.',
      },
      hipotesis: {
        titulo: 'Hipótesis',
        lista: true,
        pista: 'Solo si el estudio las lleva. Un estudio descriptivo puede no tenerlas.',
      },
      variables: {
        titulo: 'Variables',
        lista: true,
        pista: 'Las que se van a medir, tal como se van a nombrar en toda la tesis.',
      },
    },
    /**
     * Sin el tema delimitado y sin población, el problema se plantea en el aire.
     * Es el error que más caro sale: un objetivo general escrito antes de saber
     * a quién se estudia obliga a rehacer el capítulo I entero.
     */
    necesita: [{ etapa: 'tema-y-delimitacion', campos: ['tema', 'poblacion'] }],
  },

  metodologia: {
    campos: {
      enfoque: {
        titulo: 'Enfoque',
        pista: 'Cuantitativo, cualitativo o mixto. Tal cual, sin adornos.',
      },
      diseno: {
        titulo: 'Diseño',
        pista: 'No experimental, cuasiexperimental, fenomenológico…',
      },
      nivel: {
        titulo: 'Nivel o alcance',
        pista: 'Descriptivo, correlacional, explicativo.',
      },
      muestra: {
        titulo: 'Muestra',
        pista: 'Cuántos y de dónde. «120 estudiantes de la Facultad de Educación».',
      },
      muestreo: {
        titulo: 'Muestreo',
        pista: 'Probabilístico, por conveniencia, por saturación…',
      },
      tecnica: {
        titulo: 'Técnica',
        pista: 'Encuesta, entrevista, observación, análisis documental.',
      },
      instrumento: {
        titulo: 'Instrumento previsto',
        pista: 'Cómo se llama lo que se va a aplicar: «cuestionario de deserción».',
      },
      analisis: {
        titulo: 'Análisis previsto',
        lista: true,
        pista: 'Qué pruebas se piensan hacer. Una por línea.',
      },
    },
    /**
     * La metodología sin objetivos ni variables se escribe a ciegas: se acaba
     * eligiendo un diseño que no sirve para responder lo que se preguntó.
     */
    necesita: [
      { etapa: 'tema-y-delimitacion', campos: ['poblacion'] },
      { etapa: 'problema-y-objetivos', campos: ['objetivoGeneral', 'variables'] },
    ],
  },

  'instrumento-investigacion': {
    campos: {
      nombre: {
        titulo: 'Nombre del instrumento',
        pista: 'El mismo que se anunció en metodología.',
      },
      dimensiones: {
        titulo: 'Dimensiones',
        lista: true,
        pista: 'Las que mide. Deberían cubrir las variables declaradas.',
      },
      items: {
        titulo: 'Número de ítems',
        pista: 'Cuántas preguntas o reactivos tiene.',
      },
      escala: {
        titulo: 'Escala',
        pista: 'Likert de cinco puntos, dicotómica, abierta…',
      },
      validez: {
        titulo: 'Validez',
        pista: 'Cómo se validó: juicio de expertos, V de Aiken…',
      },
      confiabilidad: {
        titulo: 'Confiabilidad',
        pista: 'La prueba y su valor: «alfa de Cronbach 0,87».',
      },
    },
    necesita: [{ etapa: 'metodologia', campos: ['enfoque', 'tecnica'] }],
  },

  'analisis-datos-rstudio': {
    campos: {
      pruebas: {
        titulo: 'Pruebas realizadas',
        lista: true,
        pista: 'Las que de verdad se corrieron, no las que se pensaban correr.',
      },
      software: {
        titulo: 'Software',
        pista: 'R, SPSS, JASP…',
      },
      hallazgos: {
        titulo: 'Hallazgos principales',
        lista: true,
        pista: 'Uno por objetivo específico, en una línea cada uno.',
      },
      resultados: CIFRAS_OBTENIDAS,
    },
    necesita: [{ etapa: 'metodologia', campos: ['enfoque', 'analisis'] }],
  },

  /**
   * El capítulo de resultados del artículo, solo por sus cifras.
   *
   * No estaba registrado, y `guardar_analisis` guarda las cifras a través de
   * este registro: en un artículo no se guardaba NINGUNA, y el repaso de
   * evidencia —que sí revisa este capítulo— no tenía contra qué comparar y no
   * marcaba nada. Se registra solo ese campo; lo demás del capítulo sigue en
   * prosa, como cualquier etapa que todavía no tiene campos.
   *
   * `necesita` va vacío y explícito porque `queFalta` lo recorre sin valor por
   * defecto: sin la clave, pedir los requisitos de este capítulo reventaría.
   */
  'articulo-fase5-resultados': {
    campos: { resultados: CIFRAS_OBTENIDAS },
    necesita: [],
  },

  // ── Informe estudiantil ──────────────────────────────────────────────────
  //
  // Curso, docente, integrantes y entrega van en la ficha del proyecto, no
  // aquí: son del informe entero, no de una fase. Aquí queda lo que decide cada
  // fase y lo que la siguiente necesita saber.

  'informe-fase0-encargo': {
    campos: {
      preguntaGuia: {
        titulo: 'Pregunta guía u objetivo',
        pista: 'Lo que responde el informe, en una frase.',
      },
      esquema: {
        titulo: 'Esquema acordado',
        lista: true,
        maximo: 20,
        pista: 'Un subtítulo por línea, en el orden en que irán en el informe.',
      },
      calendario: {
        titulo: 'Calendario hasta la entrega',
        lista: true,
        maximo: 12,
        pista: 'Tarea y fecha, una por línea: «Fuentes elegidas — 2026-09-20».',
      },
    },
    necesita: [],
  },

  'informe-fase1-fuentes': {
    campos: {
      cobertura: {
        titulo: 'Fuentes por subtítulo',
        lista: true,
        maximo: 20,
        pista: 'Subtítulo y cuántas fuentes lo sostienen: «2.1 Causas — 3 fuentes».',
      },
    },
    necesita: [{ etapa: 'informe-fase0-encargo', campos: ['esquema'] }],
  },

  'informe-fase2-desarrollo': {
    campos: {},
    necesita: [{ etapa: 'informe-fase0-encargo', campos: ['esquema'] }],
  },

  // ── Trabajo de Suficiencia Profesional ───────────────────────────────────
  //
  // No hay población, muestra ni hipótesis: el objeto del trabajo es una
  // experiencia concreta en una empresa. Lo que la Fase 0 fija aquí es lo que
  // las demás necesitan para no inventar: dónde, con qué cargo, cuándo y qué
  // problema se resolvió.

  'tsp-fase0-experiencia': {
    campos: {
      empresa: {
        titulo: 'Empresa o institución',
        pista: 'Su nombre, o cómo se la va a llamar si no autoriza el nombre.',
      },
      rubro: {
        titulo: 'Rubro',
        pista: 'A qué se dedica: «distribución de alimentos», «municipalidad distrital».',
      },
      cargo: {
        titulo: 'Cargo',
        pista: 'El puesto de quien presenta el trabajo, y el área.',
      },
      periodo: {
        titulo: 'Periodo de la experiencia',
        pista: 'Desde y hasta: «marzo de 2023 a diciembre de 2025».',
      },
      experiencia: {
        titulo: 'Experiencia elegida',
        pista: 'El proyecto, la mejora o el proceso concreto que se va a contar.',
      },
      problema: {
        titulo: 'Problema que resolvió',
        pista: 'Qué fallaba antes, en una frase y con su dato si lo hay.',
      },
      evidencias: {
        titulo: 'Evidencias disponibles',
        lista: true,
        maximo: 12,
        pista: 'Una por línea: «informe de producción 2024», «actas de conformidad», «fotos de la obra».',
      },
    },
    necesita: [],
  },

  'tsp-fase1-introduccion': {
    campos: {
      problemaGeneral: {
        titulo: 'Problema general',
        pista: 'El problema de la empresa que atendió la experiencia, en interrogativa si su guía lo pide.',
      },
      objetivoGeneral: {
        titulo: 'Objetivo general',
        pista: 'Empieza por un verbo en infinitivo. Lo que se logró con la experiencia, no lo que se investigó.',
      },
      objetivosEspecificos: {
        titulo: 'Objetivos específicos',
        lista: true,
        pista: 'Uno por línea. Cada uno tendrá su resultado en el Capítulo IV.',
      },
    },
    necesita: [{ etapa: 'tsp-fase0-experiencia', campos: ['empresa', 'experiencia'] }],
  },

  'tsp-fase3-experiencia': {
    campos: {
      metodologia: {
        titulo: 'Metodología aplicada',
        pista: 'El método de trabajo, la norma o el marco que se siguió: «Lean, 5S», «PMBOK», «NTP 339.034».',
      },
      actividades: {
        titulo: 'Actividades desarrolladas',
        lista: true,
        maximo: 15,
        pista: 'Una por línea y en orden: «Diagnóstico de tiempos de despacho — marzo 2024».',
      },
      herramientas: {
        titulo: 'Herramientas y recursos',
        lista: true,
        pista: 'Software, equipos, formatos: «AutoCAD», «Excel con tablas dinámicas».',
      },
    },
    necesita: [{ etapa: 'tsp-fase1-introduccion', campos: ['objetivosEspecificos'] }],
  },

  'tsp-fase4-resultados': {
    campos: {
      indicadores: {
        titulo: 'Indicadores antes y después',
        lista: true,
        maximo: 12,
        pista: 'Uno por línea: «Tiempo de despacho: 48 h → 26 h (2023 vs 2025)».',
      },
      logros: {
        titulo: 'Logros por objetivo',
        lista: true,
        pista: 'Uno por objetivo específico, en una línea cada uno.',
      },
      resultados: CIFRAS_OBTENIDAS,
    },
    necesita: [
      { etapa: 'tsp-fase1-introduccion', campos: ['objetivosEspecificos'] },
      { etapa: 'tsp-fase3-experiencia', campos: ['actividades'] },
    ],
  },

  // ── Sesiones de aprendizaje para educación superior ──────────────────────
  //
  // El docente planifica su curso desde el sílabo. La Fase 0 es la ficha del
  // curso: lo que las demás necesitan para no inventar (tipo de institución,
  // escala, duración, formato propio). Las listas de sesiones llevan un máximo
  // alto: un ciclo tiene de 16 a 54 sesiones, y con el de siempre (8) se
  // perdían en silencio las demás.

  'sesiones-fase0-silabo': {
    campos: {
      alcance: { titulo: 'Qué quiere al final', pista: 'Solo el mapa; mapa y sesiones; o todo (con instrumentos).' },
      desdeSemana: { titulo: 'Desde qué semana', pista: 'La semana desde la que se planifica, si ya empezó el ciclo.' },
      tipoInstitucion: {
        titulo: 'Tipo de institución',
        pista: '«eesp», «iest», «universidad» u «otra» (fuera del Perú, CEPRE, escuela artística).',
      },
      pais: { titulo: 'País', pista: 'Solo si no es el Perú.' },
      gestion: { titulo: 'Gestión', pista: '«publica» o «privada».' },
      componente: { titulo: 'Componente (EESP)', pista: 'Formación general, específica o práctica e investigación.' },
      cursoOModulo: { titulo: 'Curso o módulo (EESP)', pista: '«curso» o «modulo».' },
      programa: { titulo: 'Programa o carrera', pista: 'Como sale en el sílabo.' },
      curso: { titulo: 'Curso', pista: 'Curso, unidad didáctica, módulo o experiencia curricular, como en el sílabo.' },
      ciclo: { titulo: 'Ciclo', pista: '«III», «V», «2026-I».' },
      periodo: { titulo: 'Periodo académico', pista: 'Con su año, como en el sílabo: «2027-I», «ciclo de verano 2027-0».' },
      creditos: { titulo: 'Créditos', pista: 'Los del sílabo.' },
      horas: { titulo: 'Horas', pista: 'Semanales de teoría y de práctica, y las asíncronas si las declara.' },
      semanas: { titulo: 'Semanas del periodo', pista: '16, 18…' },
      modalidad: { titulo: 'Modalidad', pista: 'Presencial, semipresencial o a distancia.' },
      competencias: {
        titulo: 'Competencias a las que contribuye',
        lista: true,
        maximo: 12,
        pista: 'Tal cual del sílabo, una por línea.',
      },
      resultadoDelCurso: {
        titulo: 'Resultado del curso',
        pista: 'Logro de la asignatura, capacidad con sus indicadores o desempeños específicos, tal cual.',
      },
      evaluacion: { titulo: 'Evaluación', pista: 'Instrumentos, pesos y fórmula, tal cual del sílabo.' },
      escala: { titulo: 'Escala', pista: '«niveles» (EESP), «0-20», o la de su sílabo fuera del Perú.' },
      notaMinima: { titulo: 'Nota mínima', pista: 'La del sílabo o su reglamento; «por confirmar» si no se sabe.' },
      enfoques: { titulo: 'Enfoques transversales', lista: true, pista: 'Los que prioriza el curso, uno por línea.' },
      areaSensible: {
        titulo: 'Área sensible',
        pista: '«sí» si trabaja con pacientes, medicamentos, máquinas o químicos: lo técnico sale de sus guías.',
      },
      unidadDePlanificacion: {
        titulo: 'Cómo se organiza el trabajo',
        lista: true,
        pista: 'Clase, semana de aula virtual, bloque largo, taller o laboratorio, simulación, práctica por rotación, inmersión.',
      },
      duracionSesion: { titulo: 'Duración de la sesión', pista: 'En minutos; si cambia por día, «180 min lunes, 90 min jueves».' },
      sesionesPorSemana: { titulo: 'Sesiones por semana', pista: '1, 2, 3…' },
      semanasDeInmersion: { titulo: 'Inmersión (EESP)', pista: 'Semanas o días en la institución educativa.' },
      formatoPropio: { titulo: 'Formato propio de sesión', pista: '«sí» o «no». La correspondencia va en la ficha.' },
      secciones: { titulo: 'Secciones', lista: true, pista: 'Una por línea, con día, horario y turno.' },
      recursos: { titulo: 'Recursos', pista: 'Proyector, internet, laboratorio, aula virtual (cuál).' },
      lenguas: { titulo: 'Lenguas', pista: 'En EIB: lengua originaria y su variedad, y castellano.' },
      guiasTecnicas: {
        titulo: 'Guías técnicas de su sede',
        lista: true,
        pista: 'Las guías, manuales o normas de las que salen los valores técnicos, con su año.',
      },
      competenciasCalificadas: {
        titulo: 'Competencias calificadas (módulo EESP)',
        lista: true,
        maximo: 3,
        pista: 'Las tres que califica el módulo.',
      },
    },
    necesita: [],
  },

  'sesiones-fase1-mapa': {
    campos: {
      totalSesiones: { titulo: 'Total de sesiones', pista: 'Cuántas filas tiene el mapa.' },
      sesiones: {
        titulo: 'Sesiones del mapa',
        lista: true,
        maximo: 60,
        pista: 'Una por línea: «S1 · Calculamos el punto de equilibrio».',
      },
      semanasDeEvaluacion: {
        titulo: 'Semanas de evaluación',
        lista: true,
        maximo: 10,
        pista: 'Una por línea: «Semana 8 · Evaluación parcial».',
      },
      evidenciaFinal: { titulo: 'Evidencia final', pista: 'El producto final del curso.' },
    },
    necesita: [{ etapa: 'sesiones-fase0-silabo', campos: ['tipoInstitucion'] }],
  },

  'sesiones-fase2-sesiones': {
    campos: {
      procesos: { titulo: 'Procesos pedagógicos que usa', lista: true, maximo: 12, pista: 'Uno por línea.' },
      estrategias: { titulo: 'Estrategias', lista: true, maximo: 12, pista: 'Una por línea: «aula invertida».' },
      grupo: { titulo: 'Su grupo', pista: 'Cuántos estudiantes, si trabajan, lo que hay que tener en cuenta.' },
      hechas: {
        titulo: 'Sesiones guardadas',
        lista: true,
        maximo: 60,
        pista: 'La lista completa cada vez: «S1», «S2», «12-A»…',
      },
    },
    necesita: [{ etapa: 'sesiones-fase0-silabo', campos: ['tipoInstitucion'] }],
  },

  'sesiones-fase3-instrumentos': {
    campos: {
      instrumentos: {
        titulo: 'Instrumentos guardados',
        lista: true,
        maximo: 40,
        pista: 'La lista completa cada vez: «Rúbrica · Informe U2».',
      },
    },
    necesita: [{ etapa: 'sesiones-fase0-silabo', campos: ['escala'] }],
  },

  'sesiones-fase4-materiales': {
    campos: {
      materiales: {
        titulo: 'Materiales guardados',
        lista: true,
        maximo: 40,
        pista: 'La lista completa cada vez: «Guía de práctica · S6».',
      },
    },
    necesita: [],
  },

  // ── Libro académico o guía ───────────────────────────────────────────────
  //
  // El plan del libro: para quién es, para qué y con qué índice. Las demás
  // fases lo leen para no repetir contenido entre capítulos ni cambiar de
  // lector a mitad del libro. Los capítulos van hasta 24, como el esquema.

  'libro-fase0-plan': {
    campos: {
      tipoLibro: {
        titulo: 'Tipo de libro',
        pista: '«guía metodológica o profesional», «libro de cátedra» o «libro desde una tesis».',
      },
      lector: {
        titulo: 'Lector',
        pista: 'Quién lo va a leer y qué sabe ya: «ingenieros que se preparan para el Green Belt».',
      },
      proposito: {
        titulo: 'Para qué es',
        pista: 'Publicar con ISBN, una editorial, un curso, RENACYT, la empresa.',
      },
      extension: {
        titulo: 'Extensión',
        pista: 'Páginas o palabras del libro entero, y por capítulo si se acordó.',
      },
      experiencia: {
        titulo: 'Experiencia del autor',
        pista: 'Lo que el autor sabe por su trabajo y el libro no saca de ninguna fuente.',
      },
      capitulos: {
        titulo: 'Capítulos del índice',
        lista: true,
        maximo: 24,
        pista: 'Uno por línea, con su número: «Capítulo 3 · La fase Medir».',
      },
    },
    necesita: [],
  },
};

/** Los campos que admite una etapa, o null si esa etapa no está registrada. */
function definicionDe(skillCode) {
  return ETAPAS[skillCode] ?? null;
}

/**
 * Limpia lo que manda el asistente.
 *
 * Se descarta en silencio lo que no está declarado en vez de rechazar la
 * llamada entera: si el asistente se inventa un campo, lo que importa es que se
 * guarde bien lo demás. Rechazarlo todo por un extra haría perder también lo
 * bueno, y esto se llama en mitad de una conversación.
 */
function limpiar(skillCode, datos) {
  const definicion = definicionDe(skillCode);
  if (!definicion || !datos || typeof datos !== 'object') return null;

  const limpio = {};

  for (const [clave, campo] of Object.entries(definicion.campos)) {
    const valor = datos[clave];
    if (valor === undefined || valor === null) continue;

    if (campo.lista) {
      const lista = (Array.isArray(valor) ? valor : [valor])
        .map((v) => String(v).trim())
        .filter(Boolean)
        .map((v) => v.slice(0, MAXIMO_TEXTO))
        .slice(0, campo.maximo ?? MAXIMO_POR_LISTA);
      if (lista.length > 0) limpio[clave] = lista;
      continue;
    }

    const texto = String(valor).trim().slice(0, MAXIMO_TEXTO);
    if (texto !== '') limpio[clave] = texto;
  }

  return Object.keys(limpio).length > 0 ? limpio : null;
}

/**
 * Añade a una lista lo que llega, sin repetir y sin pasar de su máximo.
 *
 * Es para las listas que se van completando por partes —las cifras de un
 * análisis—, no para las que se corrigen enteras como los objetivos: esas
 * siguen con `fusionar`, donde lo que llega sustituye a lo que había.
 *
 * Además de la lista devuelve qué pasó con cada cosa. Lo que no cabe NO se
 * descarta callado: vuelve en `fuera`, para que quien llama pueda decirlo.
 * Callarlo fue el defecto que esto arregla.
 *
 * Repetida es la misma cadena sin contar mayúsculas ni espacios: «r = 0.51» y
 * «R  = 0.51» son la misma cifra guardada dos veces.
 */
function acumular(skillCode, clave, anterior, entrantes, { reemplazar = false } = {}) {
  const campo = definicionDe(skillCode)?.campos?.[clave];
  if (!campo?.lista) return null;

  const maximo = campo.maximo ?? MAXIMO_POR_LISTA;
  const previa = Array.isArray(anterior) ? anterior : [];
  const lista = reemplazar ? [] : [...previa];
  const comoClave = (valor) => String(valor).toLowerCase().replace(/\s+/g, ' ').trim();
  const vistas = new Set(lista.map(comoClave));

  const limpias = (Array.isArray(entrantes) ? entrantes : [entrantes])
    .filter((valor) => valor !== undefined && valor !== null)
    .map((valor) => String(valor).trim())
    .filter(Boolean)
    .map((valor) => valor.slice(0, MAXIMO_TEXTO));

  let nuevas = 0;
  let repetidas = 0;
  const fuera = [];

  for (const valor of limpias) {
    const claveDelValor = comoClave(valor);
    if (vistas.has(claveDelValor)) {
      repetidas += 1;
      continue;
    }
    vistas.add(claveDelValor);

    if (lista.length >= maximo) {
      fuera.push(valor);
      continue;
    }

    lista.push(valor);
    nuevas += 1;
  }

  return { lista, nuevas, repetidas, fuera, maximo, sustituidas: reemplazar ? previa.length : 0 };
}

/**
 * Fusiona lo nuevo con lo que ya había.
 *
 * Un asistente que corrige los objetivos específicos no puede borrar de paso el
 * problema general solo porque esa llamada no lo mencionaba. Es la misma regla
 * que en el resto de la memoria: lo que no viene, no se toca.
 */
function fusionar(anterior, nuevo) {
  return { ...(anterior ?? {}), ...(nuevo ?? {}) };
}

/**
 * Qué le falta a una etapa para poder empezarse.
 *
 * Devuelve una lista de textos ya redactados, listos para enseñar. Vacía
 * significa que puede empezar, y también significa eso cuando la etapa no está
 * registrada: no se inventan requisitos donde no se han declarado.
 */
function queFalta(skillCode, porEtapa) {
  const definicion = definicionDe(skillCode);
  if (!definicion) return [];

  const avisos = [];

  for (const requisito of definicion.necesita) {
    const previa = ETAPAS[requisito.etapa];
    const datos = porEtapa.get(requisito.etapa) ?? {};

    for (const clave of requisito.campos) {
      const valor = datos[clave];
      const puesto = Array.isArray(valor) ? valor.length > 0 : Boolean(valor);
      if (puesto) continue;

      const titulo = previa?.campos?.[clave]?.titulo ?? clave;
      avisos.push(titulo);
    }
  }

  return avisos;
}

/** Cómo se ven los datos de una etapa dentro del bloque que lee el asistente. */
function comoTexto(skillCode, datos) {
  const definicion = definicionDe(skillCode);
  if (!definicion || !datos) return [];

  const lineas = [];

  for (const [clave, campo] of Object.entries(definicion.campos)) {
    const valor = datos[clave];
    if (valor === undefined || valor === null) continue;

    if (campo.lista) {
      if (!Array.isArray(valor) || valor.length === 0) continue;
      lineas.push(`      ${campo.titulo}:`);
      valor.forEach((v, i) => lineas.push(`        ${i + 1}. ${v}`));
      continue;
    }

    lineas.push(`      ${campo.titulo}: ${valor}`);
  }

  return lineas;
}

/**
 * Los campos de UNA etapa, en el orden en que están declarados.
 *
 * Devuelve lista vacía cuando la etapa no está registrada, que es lo mismo que
 * dice `definicionDe`: esos capítulos se apañan con el resumen en prosa y eso
 * no es un fallo, es que no llevan campos.
 */
function camposDe(skillCode) {
  const definicion = definicionDe(skillCode);
  if (!definicion) return [];

  return Object.entries(definicion.campos).map(([clave, campo]) => ({
    clave,
    titulo: campo.titulo,
    pista: campo.pista,
    lista: campo.lista === true,
  }));
}

/** Para la descripción de la herramienta: qué campos acepta cada etapa. */
function catalogoParaElAsistente() {
  return Object.keys(ETAPAS).map((skillCode) => {
    const campos = camposDe(skillCode).map(
      (campo) => `${campo.clave}${campo.lista ? ' (lista)' : ''} — ${campo.pista}`,
    );
    return `${skillCode}:\n    ${campos.join('\n    ')}`;
  });
}

module.exports = {
  acumular,
  MAXIMO_CIFRAS,
  ETAPAS,
  definicionDe,
  limpiar,
  fusionar,
  queFalta,
  comoTexto,
  camposDe,
  catalogoParaElAsistente,
  MAXIMO_TEXTO,
  MAXIMO_POR_LISTA,
};
