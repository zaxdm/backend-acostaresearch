-- Contactos guardados del WhatsApp Business (11-dic-2026): Meta los manda por el webhook
-- smb_app_state_sync (coexistencia). El bot no responde a quien está en la agenda.
-- Tabla nueva; no cambia ninguna fila que ya existiera.

CREATE TABLE `SocialContactoGuardado` (
  `cuenta` VARCHAR(100) NOT NULL, `contacto` VARCHAR(100) NOT NULL,
  `nombre` VARCHAR(120) NOT NULL DEFAULT '', `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`cuenta`, `contacto`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
