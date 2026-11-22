-- Alerta nueva: la licencia de una sola investigación pidió el método para otro
-- tema (ver `licensing/license.tema`). Solo añade un valor al enum; las filas que
-- ya hay no cambian.

-- AlterTable
ALTER TABLE `license_alerts` MODIFY `kind` ENUM('VOLUMEN', 'SESIONES_SOLAPADAS', 'CONSULTAS_INCOHERENTES', 'EXTRACCION', 'OTRO_TEMA') NOT NULL;
