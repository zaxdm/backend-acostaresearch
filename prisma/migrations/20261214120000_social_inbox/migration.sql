-- Índices aditivos para páginas de contactos, último mensaje y canal SSE entre procesos.
CREATE INDEX `SocialConversacion_canal_ultimoMensajeAt_id_idx` ON `SocialConversacion` (`canal`, `ultimoMensajeAt`, `id`);
CREATE INDEX `SocialConversacion_updatedAt_idx` ON `SocialConversacion` (`updatedAt`);
CREATE INDEX `SocialTrabajo_conversacionId_createdAt_id_idx` ON `SocialTrabajo` (`conversacionId`, `createdAt`, `id`);
CREATE INDEX `SocialTrabajo_updatedAt_idx` ON `SocialTrabajo` (`updatedAt`);
