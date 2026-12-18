'use strict';

/**
 * Suma lo que pesaron las respuestas del conector, a partir del registro.
 *
 * El backend escribe una línea por llamada al conector (`mcp.medida`): cuántos
 * caracteres escribió el asistente del tesista para llamar y cuántos se le
 * devolvieron. Este script lee el registro por la entrada estándar y dice qué
 * herramientas pesan más y cuánto se lleva una licencia en un día.
 *
 * No toca la base ni el servidor: solo lee lo que se le pasa.
 *
 * Uso (desde backend/):
 *   ssh acosta "journalctl -u acostaresearch --since '7 days ago' -o cat --no-pager" | node scripts/medir-conector.js
 *   … | node scripts/medir-conector.js --desde 2026-12-18
 *
 * Si sale «0 llamadas»: o nadie usó el conector en ese tiempo, o el LOG_LEVEL
 * del servidor está por encima de `info` y las líneas no se escriben.
 *
 * Los tokens son aproximados (3,3 caracteres por token). Sirven para comparar
 * una herramienta con otra y un mes con otro, no como cifra exacta.
 */

const { leerMedidas, resumirMedidas, aTokens } = require('../src/modules/mcp/mcp.medida');

const miles = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const porcentaje = (parte, todo) => (todo > 0 ? `${((parte / todo) * 100).toFixed(1).replace('.', ',')} %` : '—');

/** Una tabla de texto con las columnas alineadas; la primera a la izquierda. */
function tabla(cabecera, filas) {
  const anchos = cabecera.map((titulo, i) => Math.max(titulo.length, ...filas.map((f) => String(f[i]).length)));
  const renglon = (celdas) =>
    celdas.map((celda, i) => (i === 0 ? String(celda).padEnd(anchos[i]) : String(celda).padStart(anchos[i]))).join('  ');
  return [renglon(cabecera), anchos.map((a) => '─'.repeat(a)).join('  '), ...filas.map(renglon)].join('\n');
}

function informe(resumen, { desde }) {
  const partes = [];
  partes.push(
    `Medida del conector${desde ? ` desde el ${desde}` : ''}: ${miles(resumen.llamadas)} llamadas.`,
  );
  if (resumen.llamadas === 0) {
    partes.push(
      'No hay ninguna línea de medida. O no hubo llamadas, o el LOG_LEVEL del servidor no deja pasar «info».',
    );
    return partes.join('\n\n');
  }

  partes.push(
    `Lo que el conector DEVOLVIÓ: ${miles(resumen.salidaTotal)} caracteres (≈ ${miles(aTokens(resumen.salidaTotal))} tokens).\n` +
      tabla(
        ['herramienta', 'llamadas', 'media', 'p95', 'máxima', 'total', '% del total', 'con guía', 'imágenes', 'fallos'],
        resumen.herramientas.map((h) => [
          h.tool,
          miles(h.llamadas),
          miles(h.salida.media),
          miles(h.salida.p95),
          miles(h.salida.maxima),
          miles(h.salida.total),
          porcentaje(h.salida.total, resumen.salidaTotal),
          miles(h.conGuia),
          miles(h.imagenes),
          miles(h.fallos),
        ]),
      ),
  );

  const porEntrada = [...resumen.herramientas].sort((a, b) => b.entrada.total - a.entrada.total);
  partes.push(
    `Lo que el asistente ESCRIBIÓ para llamar: ${miles(resumen.entradaTotal)} caracteres (≈ ${miles(aTokens(resumen.entradaTotal))} tokens). ` +
      'Es lo más caro para el tesista: lo escribe su asistente.\n' +
      tabla(
        ['herramienta', 'llamadas', 'media', 'p95', 'máxima', 'total', '% del total'],
        porEntrada.map((h) => [
          h.tool,
          miles(h.llamadas),
          miles(h.entrada.media),
          miles(h.entrada.p95),
          miles(h.entrada.maxima),
          miles(h.entrada.total),
          porcentaje(h.entrada.total, resumen.entradaTotal),
        ]),
      ),
  );

  const d = resumen.licenciaYDia;
  if (d.cuantos > 0) {
    const fila = (nombre, r, enTokens) => [
      nombre,
      miles(r.media),
      miles(r.p95),
      miles(r.maxima),
      enTokens ? miles(aTokens(r.media)) : '',
      enTokens ? miles(aTokens(r.maxima)) : '',
    ];
    partes.push(
      `Por licencia y día (${miles(d.cuantos)} ${d.cuantos === 1 ? 'caso' : 'casos'}; es lo más parecido a «una conversación» que ve el servidor):\n` +
        tabla(
          ['', 'media', 'p95', 'máxima', '≈ tokens (media)', '≈ tokens (máxima)'],
          [fila('llamadas', d.llamadas, false), fila('devuelto', d.salida, true), fila('escrito', d.entrada, true)],
        ),
    );
  }

  partes.push(`Asistente: ${resumen.clientes.map(([cliente, n]) => `${cliente} ${miles(n)}`).join(' · ')}.`);
  partes.push(
    'No cuenta la lista de herramientas, que viaja aparte en cada conversación: esa se mide con ' +
      'scripts/medir-lista-conector.js.',
  );
  return partes.join('\n\n');
}

/** `--desde 2026-12-18` o `--desde=2026-12-18`. */
function leerDesde(argumentos) {
  const i = argumentos.findIndex((a) => a === '--desde' || a.startsWith('--desde='));
  if (i === -1) return null;
  const valor = argumentos[i].includes('=') ? argumentos[i].split('=')[1] : argumentos[i + 1];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor ?? '')) {
    throw new Error('--desde va con una fecha así: 2026-12-18');
  }
  return valor;
}

async function main() {
  const desde = leerDesde(process.argv.slice(2));
  if (process.stdin.isTTY) {
    throw new Error('Pásale el registro por la entrada estándar. El uso está en la cabecera de este archivo.');
  }

  const trozos = [];
  for await (const trozo of process.stdin) trozos.push(trozo);
  const medidas = leerMedidas(Buffer.concat(trozos).toString('utf8'), { desde });

  process.stdout.write(`${informe(resumirMedidas(medidas), { desde })}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = { informe, leerDesde };
