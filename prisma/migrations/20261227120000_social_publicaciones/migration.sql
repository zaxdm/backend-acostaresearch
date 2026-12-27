-- Video de las publicaciones de Facebook (27-dic-2026): el bot responde los comentarios según
-- lo que se dice en el video, transcrito una vez por post. La conversación de Messenger que
-- sigue al comentario guarda de qué post viene.
-- Tabla y columna nuevas; no cambia ninguna fila que ya existiera.

CREATE TABLE `SocialPublicacion` (
  `postId` VARCHAR(150) NOT NULL, `texto` TEXT NULL, `transcripcion` TEXT NULL,
  `estado` VARCHAR(12) NOT NULL, `error` VARCHAR(300) NULL, `intentos` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`postId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `SocialConversacion` ADD COLUMN `publicacionId` VARCHAR(150) NULL;
