'use strict';

/**
 * Las figuras del Word que subió el tesista, para su Word del método.
 *
 * EL PROBLEMA QUE RESUELVE
 * ------------------------
 * El avance se reparte como texto, así que sus imágenes se perdían. Claude
 * conservaba el rótulo y el Word salía con «[Insertar aquí la Figura 1:
 * figura1-cotizacion-oro.png]», aunque la imagen estaba en el archivo que él
 * mismo subió (30-nov-2026).
 *
 * CÓMO SE RECONOCEN
 * -----------------
 * Al subirlo se guarda cada PNG junto al título de su rótulo. El nombre de
 * archivo de la marca lo inventa Claude, así que al armar el Word se busca por
 * el TÍTULO, y tiene que ser el mismo.
 *
 * ANTE LA DUDA, NINGUNA
 * ---------------------
 * Una figura cambiada es peor que una marca amarilla. El rótulo puede ir encima
 * (APA) o debajo de la imagen, y entre dos figuras seguidas no se sabe de cuál
 * es: se mira cómo van todos los del documento, y el que siga siendo dudoso se
 * deja. Un gráfico de Word o de Excel ocupa su sitio aunque no se pueda copiar,
 * y una tabla separa: sin eso, su rótulo se quedaba con la imagen de la figura
 * siguiente. Tampoco se usa un título repetido. Solo PNG, que es lo único que el
 * Word sabe incrustar.
 */

const crypto = require('crypto');
const path = require('path');

const documento = require('./project.documento');

/** «Figura 1. Título», «Figura 1: título», «Figura 1 Título» o «Figura 1» sola; no «Figura 1 muestra…». */
const ROTULO_RE = /^\s*[Ff](?:igura|IGURA)\s+\d+(?:\.\d+)*(?:\s*[.:\-–—]\s*(.*)|\s+([\p{Lu}\d¿«"“].*)|\s*)$/su;
/** Cualquier gráfico: imagen, gráfico de Excel, SmartArt, dibujo antiguo u objeto. */
const GRAFICO_RE = /<w:(drawing|pict|object)\b(?:(?!<\/w:\1>)[\s\S])*<\/w:\1>/g;

/**
 * ¿La imagen está recortada o girada en el Word?
 *
 * El archivo guarda la imagen ENTERA y el recorte va aparte. Copiarla enseñaría
 * lo que el tesista tapó: en una tesis real, una captura recortada traía detrás
 * todas las pestañas de su navegador. De 56 Word con figuras, 24 tenían alguna.
 */
const EDITADA_RE =
  /<a:srcRect\b[^>]*\b[ltrb]="-?0*[1-9]|<a:xfrm\b[^>]*\b(?:rot="-?0*[1-9]|flip[HV]="(?:1|true|on)")|\bcrop(?:left|top|right|bottom)="/;

/** Los gráficos de un párrafo: el id de su imagen, o null si no es UNA imagen que se pueda copiar. */
function graficosDe(xml) {
  // `mc:Fallback` es la copia antigua del mismo dibujo.
  const unaVez = xml.replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, '');
  return [...unaVez.matchAll(GRAFICO_RE)].map(([grafico]) => {
    const ids = [...grafico.matchAll(/\br:embed="([^"]+)"/g)].map((m) => m[1]);
    return ids.length === 1 && !EDITADA_RE.test(grafico) ? ids[0] : null;
  });
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Para que un Word con cien capturas no llene el disco del servidor. */
const MAXIMO_FIGURAS = 40;
const MAXIMO_BYTES = 5 * 1024 * 1024;

/** Solo letras y números, sin tildes: lo que decide si dos títulos son el mismo. */
const claveDeTitulo = (titulo) =>
  String(titulo ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** De cada relación de imagen, su archivo dentro del .docx. */
function imagenesDe(zip) {
  const rels = zip.getEntry('word/_rels/document.xml.rels')?.getData().toString('utf8') ?? '';
  const rutas = new Map();
  for (const [relacion] of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = relacion.match(/\bId="([^"]+)"/)?.[1];
    const destino = relacion.match(/\bTarget="([^"]+)"/)?.[1];
    if (!id || !destino || !/\/image"/.test(relacion) || /TargetMode="External"/.test(relacion)) continue;
    rutas.set(id, destino.startsWith('/') ? destino.slice(1) : path.posix.normalize(`word/${destino}`));
  }
  return rutas;
}

/** Los párrafos con texto o gráfico, y los rótulos con los gráficos que tienen al lado. */
function rotulosDe(parrafos, xml) {
  const utiles = parrafos
    .map((p) => ({
      texto: p.texto.trim(),
      imagenes: p.enTabla ? [] : graficosDe(xml.slice(p.inicio, p.fin)),
      enTabla: p.enTabla,
    }))
    // Los de una tabla se quedan, aunque estén vacíos: separan lo de antes de lo de después.
    .filter((p) => p.texto || p.imagenes.length > 0 || p.enTabla);

  const rotulos = [];
  utiles.forEach((p, i) => {
    const rotulo = p.enTabla ? null : ROTULO_RE.exec(p.texto);
    if (!rotulo || p.texto.length > 300) return;

    let titulo = (rotulo[1] ?? rotulo[2] ?? '').trim();
    let detras = i + 1;
    // APA: «Figura 1» en una línea y el título en la siguiente.
    if (!titulo && utiles[detras]?.texto && !utiles[detras].enTabla && utiles[detras].imagenes.length === 0) {
      titulo = utiles[detras].texto;
      detras += 1;
    }
    if (!claveDeTitulo(titulo) || titulo.length > 300) return;

    rotulos.push({
      titulo,
      propia: p.imagenes,
      antes: utiles[i - 1]?.imagenes ?? [],
      despues: utiles[detras]?.imagenes ?? [],
    });
  });
  return rotulos;
}

/** La imagen de cada rótulo, o null si no está claro cuál es. */
function elegir(rotulos) {
  const sueltos = rotulos.filter((r) => r.propia.length === 0);
  const todosEncima = sueltos.every((r) => r.despues.length > 0);
  const todosDebajo = sueltos.every((r) => r.antes.length > 0);

  // Cuando los rótulos no siguen todos el mismo orden, una imagen que está al
  // lado de dos rótulos no es de ninguno.
  const vecinos = new Map();
  for (const r of rotulos) {
    for (const id of new Set([...r.antes, ...r.despues])) vecinos.set(id, (vecinos.get(id) ?? 0) + 1);
  }

  return rotulos.map((r) => {
    let opciones;
    if (r.propia.length > 0) opciones = r.propia;
    else if (todosEncima !== todosDebajo) opciones = todosEncima ? r.despues : r.antes;
    else {
      opciones = r.antes.length > 0 && r.despues.length > 0 ? [] : [...r.antes, ...r.despues];
      if (opciones.some((id) => vecinos.get(id) > 1)) opciones = [];
    }
    // Dos imágenes en un mismo párrafo: no se sabe cuál, o son las dos.
    return { titulo: r.titulo, id: opciones.length === 1 ? opciones[0] : null };
  });
}

/**
 * Las figuras con rótulo del Word: `[{ titulo, archivo, bytes }]`.
 *
 * Nunca lanza: el avance se sube igual aunque sus figuras no se puedan leer.
 */
function extraer(buffer) {
  try {
    const { zip, xml } = documento.abrir(buffer);
    // La mayoría no trae ninguna imagen: sin esto se recorrería el Word entero otra vez.
    if (!xml.includes('r:embed="') || !/figura/i.test(xml)) return [];
    const rutas = imagenesDe(zip);
    const elegidas = elegir(rotulosDe(documento.parrafosDe(xml), xml)).filter((f) => f.id);

    const usos = new Map();
    const titulos = new Map();
    for (const f of elegidas) {
      usos.set(f.id, (usos.get(f.id) ?? 0) + 1);
      titulos.set(claveDeTitulo(f.titulo), (titulos.get(claveDeTitulo(f.titulo)) ?? 0) + 1);
    }

    const figuras = [];
    for (const { titulo, id } of elegidas) {
      if (figuras.length >= MAXIMO_FIGURAS) break;
      if (usos.get(id) > 1 || titulos.get(claveDeTitulo(titulo)) > 1) continue;
      const entrada = rutas.has(id) ? zip.getEntry(rutas.get(id)) : null;
      if (!entrada || entrada.header.size > MAXIMO_BYTES) continue;
      const bytes = entrada.getData();
      if (!bytes?.subarray(0, PNG.length).equals(PNG)) continue;
      const huella = crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16);
      figuras.push({ titulo, archivo: `avance-${huella}.png`, bytes });
    }
    return figuras;
  } catch {
    return [];
  }
}

/** El archivo guardado cuyo título es ese, o null. */
function archivoDe(lista, titulo) {
  const clave = claveDeTitulo(titulo);
  if (!clave) return null;
  return (Array.isArray(lista) ? lista : []).find((f) => claveDeTitulo(f.titulo) === clave)?.archivo ?? null;
}

module.exports = { extraer, archivoDe, claveDeTitulo };
