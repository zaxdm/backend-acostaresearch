'use strict';

/**
 * Las observaciones del asesor por el enlace del documento (11-dic-2026).
 *
 * Antes, un PDF que no era un reporte de Turnitin se rechazaba; ahora es la
 * ficha de revisión o el dictamen del asesor y se guarda como sus
 * observaciones. El recibo de entrega de Turnitin se sigue rechazando.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { pdfCon } = require('./ayudas/archivos');
const reporteIa = require('../src/modules/projects/project.reporte-ia');

const sustituir = (ruta, exports) => {
  const id = require.resolve(ruta);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const TESIS = 'METODO_DE_TESIS_HUMANIZADOR';
const llamadas = { observaciones: [] };

sustituir('../src/modules/licensing/license.service', {
  listForUser: async () => [{ productCode: TESIS, status: 'ACTIVE', expiresAt: null }],
});
sustituir('../src/modules/projects/documento.service', {
  fichaDelPanel: async () => null,
  // El servicio de verdad lee el PDF con `reporteIa.leer`: aquí también.
  subirReporte: async ({ buffer }) => {
    await reporteIa.leer(buffer);
    return { tipo: 'ia' };
  },
  subirObservaciones: async (args) => {
    llamadas.observaciones.push(args);
    return { nombre: args.nombre, subidoAt: new Date().toISOString(), caracteres: 100, hayDocumento: false };
  },
});

const documento = require('../src/modules/projects/project.subida-documento');
const rutas = require('../src/modules/projects/project.routes');

const FICHA = Array.from(
  { length: 30 },
  (_, i) => `Criterio ${i + 1}. El indice no sirve: todas las entradas indican la pagina 1. Corregir la letra.`,
);

function subir(buffer, nombre) {
  const capa = rutas.stack.find((c) => c.route?.path === '/documento-enlace/:token' && c.route.methods.post);
  const final = capa.route.stack[capa.route.stack.length - 1].handle;
  const { url } = documento.enlace({ userId: 'u1', productCode: TESIS });
  return new Promise((resolve) => {
    const res = {
      status(codigo) {
        this.codigo = codigo;
        return this;
      },
      json(cuerpo) {
        resolve({ codigo: this.codigo ?? 200, cuerpo });
        return this;
      },
    };
    const req = {
      params: { token: url.split('/').pop() },
      enlaceDeDocumento: { userId: 'u1', productCode: TESIS },
      body: buffer,
      get: (cabecera) => (cabecera === 'X-Nombre-Archivo' ? encodeURIComponent(nombre) : undefined),
    };
    final(req, res, (error) => resolve({ error }));
  });
}

test('un PDF que no es un reporte de Turnitin se marca como «no es reporte»', async () => {
  await assert.rejects(reporteIa.leer(pdfCon(FICHA)), (e) => e instanceof reporteIa.ReporteNoValido && e.noEsReporte === true);
});

test('el recibo de entrega de Turnitin sigue rechazándose, no pasa por observaciones', async () => {
  const recibo = pdfCon(['Recibo digital', 'Este recibo confirma que su trabajo ha sido recibido por Turnitin.', 'Identificador de la entrega: 123']);
  await assert.rejects(reporteIa.leer(recibo), (e) => e instanceof reporteIa.ReporteNoValido && !e.noEsReporte);
});

test('por el enlace, la ficha del asesor en PDF se guarda como sus observaciones', async () => {
  llamadas.observaciones = [];
  const { codigo, cuerpo, error } = await subir(pdfCon(FICHA), 'Reevaluacion.pdf');
  assert.equal(error, undefined);
  assert.equal(codigo, 200);
  assert.equal(cuerpo.data.observaciones.nombre, 'Reevaluacion.pdf');
  assert.match(cuerpo.message, /observaciones de tu asesor/);
  assert.match(cuerpo.message, /Sube también tu Word/);
  assert.equal(llamadas.observaciones.length, 1);
});
