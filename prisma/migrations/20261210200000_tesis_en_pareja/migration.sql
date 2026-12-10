-- Tesis en pareja (10-dic-2026): una tesis para dos personas, cada una con su
-- propia URL del conector y la misma tesis. S/200 en la web; S/150 por código del Live.
--
-- Lo que añade:
--   · `plans.pareja`: el plan entrega una licencia que deja añadir un compañero.
--   · `activation_codes.pareja`: lo mismo para un código de activación.
--   · En `licenses`: `pareja`, `parejaCorreo` y `parejaCambios` (en la del titular)
--     y `parejaDeId` y `parejaUserId` (en la del compañero).
--   · El plan a la venta, TESIS_PAREJA, copiado del método de tesis con los topes
--     al doble (son dos personas sobre el mismo cupo).
--
-- No cambia ninguna fila que ya existiera.

-- AlterTable
ALTER TABLE `plans` ADD COLUMN `pareja` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `activation_codes` ADD COLUMN `pareja` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `licenses` ADD COLUMN `pareja` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `parejaCambios` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `parejaCorreo` VARCHAR(255) NULL,
    ADD COLUMN `parejaDeId` CHAR(36) NULL,
    ADD COLUMN `parejaUserId` CHAR(36) NULL;

-- CreateIndex
CREATE INDEX `licenses_parejaDeId_idx` ON `licenses`(`parejaDeId`);

-- CreateIndex
CREATE INDEX `licenses_parejaUserId_idx` ON `licenses`(`parejaUserId`);

-- AddForeignKey
ALTER TABLE `licenses` ADD CONSTRAINT `licenses_parejaDeId_fkey` FOREIGN KEY (`parejaDeId`) REFERENCES `licenses`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `licenses` ADD CONSTRAINT `licenses_parejaUserId_fkey` FOREIGN KEY (`parejaUserId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- El plan a la venta, copiado del de tesis. Sin precio en dólares (PayPal/Hotmart)
-- hasta que se ponga en /admin. Si no hay plan de tesis, no se crea nada.
INSERT INTO `plans` (`id`, `code`, `name`, `description`, `words`, `priceCents`, `currency`, `durationDays`, `active`, `sortOrder`, `kind`, `productCode`,
  `mcpCallsPerDay`, `mcpCallsPerMonth`, `mcpCostCentsPerMonth`, `mcpCallsTotal`, `mcpCostCentsTotal`, `mcpDelivery`, `pareja`, `createdAt`, `updatedAt`)
SELECT UUID(), 'TESIS_PAREJA', 'Tesis en pareja', 'Una tesis para dos: cada uno con su propio acceso y los dos en el mismo proyecto',
  p.`words`, 20000, 'PEN', p.`durationDays`, true, p.`sortOrder` + 1, 'LICENSE', p.`productCode`,
  p.`mcpCallsPerDay` * 2, p.`mcpCallsPerMonth` * 2, p.`mcpCostCentsPerMonth` * 2, p.`mcpCallsTotal` * 2, p.`mcpCostCentsTotal` * 2, p.`mcpDelivery`,
  true, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `plans` p
WHERE p.`code` = 'METODO_DE_TESIS_HUMANIZADOR' AND p.`kind` = 'LICENSE'
  AND NOT EXISTS (SELECT 1 FROM `plans` WHERE `code` = 'TESIS_PAREJA');
