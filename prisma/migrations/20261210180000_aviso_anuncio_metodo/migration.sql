-- Anuncio mensual del Método a quien se registró y nunca compró. Solo añade un valor.
ALTER TABLE `avisos_avance` MODIFY `tipo` ENUM('SIN_CONECTAR', 'SIN_AVANZAR', 'FALTA_FORMATO', 'VENCE_PRONTO', 'ANUNCIO_METODO') NOT NULL;
