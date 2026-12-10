'use strict';

/**
 * El anuncio mensual del Método a quien se registró y nunca compró, a mano.
 *
 * No hace falta para que salgan: con ANUNCIOS_METODO_ACTIVOS=true el servidor
 * los manda en la pasada diaria de avisos (ver `modules/avisos/anuncios.service.js`).
 * Sirve para mirar a quién se escribiría antes de encenderlo.
 *
 * Uso:  npm run avisos:anuncios -- --ver    enseña a quién escribiría y qué pieza
 *       npm run avisos:anuncios             manda los de hoy (solo si están encendidos)
 */

const prisma = require('../src/lib/prisma');
const anunciosService = require('../src/modules/avisos/anuncios.service');

const soloVer = process.argv.includes('--ver');

anunciosService
  .enviarDelDia({ soloVer })
  .then(({ enviados, fallados, lista }) => {
    if (soloVer) {
      for (const fila of lista) console.log(`  n.º ${String(fila.numero).padEnd(3)} ${fila.pieza.padEnd(13)} ${fila.email}`);
      console.log(`prueba: ${lista.length} anuncios saldrían hoy`);
    } else {
      console.log(`${enviados} enviados${fallados ? `, ${fallados} fallaron` : ''}`);
      if (fallados > 0 && enviados === 0) process.exitCode = 1;
    }
  })
  .catch((error) => {
    console.error('No se pudo hacer la pasada de anuncios:', error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
