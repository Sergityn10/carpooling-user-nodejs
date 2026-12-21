-- Eventos públicos/privados + código de acceso (2026-12). Idempotente: se puede ejecutar varias veces.
-- Solo AÑADE columnas e índices; no modifica ni borra datos existentes.
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'visibility');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `visibility` ENUM(''PUBLIC'',''PRIVATE'') NOT NULL DEFAULT ''PUBLIC''', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'slug');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `slug` VARCHAR(160) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'share_token');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `share_token` VARCHAR(64) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @db := DATABASE();
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND INDEX_NAME = 'service_events_slug_key');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD UNIQUE KEY `service_events_slug_key` (`slug`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND INDEX_NAME = 'service_events_share_token_key');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD UNIQUE KEY `service_events_share_token_key` (`share_token`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'service_events' AND INDEX_NAME = 'service_events_visibility_idx');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD INDEX `service_events_visibility_idx` (`visibility`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- Código corto de acceso a eventos (join_code)
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'service_events' AND COLUMN_NAME = 'join_code');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD COLUMN `join_code` VARCHAR(12) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'service_events' AND INDEX_NAME = 'service_events_join_code_key');
SET @sql := IF(@exists = 0, 'ALTER TABLE `service_events` ADD UNIQUE KEY `service_events_join_code_key` (`join_code`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
