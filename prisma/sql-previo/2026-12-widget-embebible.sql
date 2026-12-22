-- Widget embebible de viajes por evento (2026-12). Idempotente: se puede ejecutar varias veces.
-- Solo AÑADE columnas e índices; no modifica ni borra datos existentes.
SET @db := DATABASE();

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'embed_enabled');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `embed_enabled` TINYINT(1) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'embed_token');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `embed_token` VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'embed_allowed_origins');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `embed_allowed_origins` TEXT NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND INDEX_NAME = 'service_events_embed_token_key');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD UNIQUE KEY `service_events_embed_token_key` (`embed_token`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
