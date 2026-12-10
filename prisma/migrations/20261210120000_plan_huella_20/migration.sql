-- Plan de Huella IA «20 al día» (10-dic-2026): S/20 por 30 días, 20 análisis al día
-- (y 20 reportes guardados) en vez de los 5 de siempre. Lo compra cualquiera con cuenta.
--
-- Lo que añade:
--   · Un tipo de plan nuevo, HUELLA.
--   · `huella_planes`: una fila por cuenta con el tope diario y hasta cuándo dura.
--   · El plan a la venta, HUELLA_20.
--
-- No toca ninguna fila que ya existiera.

-- AlterEnum
ALTER TABLE `plans` MODIFY `kind` ENUM('WORDS', 'LICENSE', 'DOCUMENTO', 'EPICURO', 'HUELLA') NOT NULL DEFAULT 'WORDS';

-- CreateTable
CREATE TABLE `huella_planes` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `planCode` VARCHAR(40) NOT NULL,
    `topeDiario` INTEGER NOT NULL,
    `activatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `avisoVenceDe` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `huella_planes_userId_key`(`userId`),
    INDEX `huella_planes_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `huella_planes` ADD CONSTRAINT `huella_planes_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- El plan a la venta. `words` lleva el tope diario (20): es el número que entrega,
-- como las palabras de una bolsa; ver `huella.planes`.
INSERT INTO `plans` (`id`, `code`, `name`, `description`, `words`, `priceCents`, `currency`, `durationDays`, `active`, `sortOrder`, `kind`, `productCode`, `createdAt`, `updatedAt`)
SELECT UUID(), 'HUELLA_20', 'Huella IA · 20 al día', 'Detector Huella IA: 20 análisis al día por 30 días', 20, 2000, 'PEN', 30, true, 910, 'HUELLA', NULL, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
WHERE NOT EXISTS (SELECT 1 FROM `plans` WHERE `code` = 'HUELLA_20');
