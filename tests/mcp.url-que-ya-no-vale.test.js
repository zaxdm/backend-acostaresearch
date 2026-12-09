'use strict';

/**
 * Quien llama al conector con una URL que ya no está (casi siempre porque se
 * generó otra en el panel y la anterior quedó anulada) tiene que leer qué pasó
 * y qué hacer, no «esta licencia no existe», que parece una cuenta rota.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const router = require('../src/modules/mcp/mcp.router');
const { URL_QUE_YA_NO_VALE } = require('../src/modules/licensing/license.service');

async function llamar(token) {
  const app = express();
  app.use(express.json());
  app.use('/mcp', router);
  const servidor = app.listen(0);
  try {
    const { port } = servidor.address();
    const res = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    return { status: res.status, cuerpo: await res.json() };
  } finally {
    servidor.close();
  }
}

test('el mensaje dice que la URL ya no vale y cómo seguir', () => {
  assert.match(URL_QUE_YA_NO_VALE, /ya no vale/);
  assert.match(URL_QUE_YA_NO_VALE, /se generó una nueva/);
  assert.match(URL_QUE_YA_NO_VALE, /acostaresearch\.com/);
  assert.doesNotMatch(URL_QUE_YA_NO_VALE, /licencia no existe/);
});

test('una URL que no es de ninguna licencia recibe ese mensaje, sin tocar la base', async () => {
  const { status, cuerpo } = await llamar('esto-no-es-una-licencia');
  // 403 y no 401: con 401, claude.ai pide iniciar sesión (OAuth) y deja el
  // conector bloqueado aunque después se pegue la URL buena.
  assert.equal(status, 403);
  assert.equal(cuerpo.error.code, -32001);
  assert.equal(cuerpo.error.message, URL_QUE_YA_NO_VALE);
});
