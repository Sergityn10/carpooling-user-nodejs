-- Gestión de pagos fallidos (2026-12). Idempotente: se puede ejecutar varias veces.
-- Solo AÑADE columnas, índices y tablas; no modifica ni borra datos existentes.
SET @db := DATABASE();

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND COLUMN_NAME = 'payer_user_id');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD COLUMN `payer_user_id` VARCHAR(36) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND COLUMN_NAME = 'recipient_user_id');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD COLUMN `recipient_user_id` VARCHAR(36) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND COLUMN_NAME = 'id_trayecto');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD COLUMN `id_trayecto` VARCHAR(36) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND COLUMN_NAME = 'failure_reason');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD COLUMN `failure_reason` VARCHAR(500) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND INDEX_NAME = 'payment_intents_payer_user_id_idx');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD INDEX `payment_intents_payer_user_id_idx` (`payer_user_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND INDEX_NAME = 'payment_intents_recipient_user_id_idx');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD INDEX `payment_intents_recipient_user_id_idx` (`recipient_user_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'payment_intents' AND INDEX_NAME = 'payment_intents_id_trayecto_idx');
SET @sql := IF(@exists = 0, 'ALTER TABLE `payment_intents` ADD INDEX `payment_intents_id_trayecto_idx` (`id_trayecto`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @exists := (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'wallet_configs' AND COLUMN_NAME = 'payments_block_reason');
SET @sql := IF(@exists = 0, 'ALTER TABLE `wallet_configs` ADD COLUMN `payments_block_reason` VARCHAR(500) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS `payment_incidents` (
  `id` VARCHAR(36) NOT NULL,
  `payment_intent_id` VARCHAR(255) NOT NULL,
  `type` VARCHAR(40) NOT NULL,
  `status` VARCHAR(20) NOT NULL DEFAULT 'open',
  `id_reserva` VARCHAR(255) NULL,
  `id_trayecto` VARCHAR(36) NULL,
  `payer_user_id` VARCHAR(36) NULL,
  `recipient_user_id` VARCHAR(36) NULL,
  `amount` INTEGER NOT NULL DEFAULT 0,
  `currency` VARCHAR(10) NOT NULL DEFAULT 'eur',
  `last_error` VARCHAR(500) NULL,
  `recovery_checkout_session_id` VARCHAR(255) NULL,
  `recovery_payment_intent_id` VARCHAR(255) NULL,
  `resolution_note` VARCHAR(500) NULL,
  `resolved_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `payment_incidents_payment_intent_id_type_key` (`payment_intent_id`, `type`),
  INDEX `payment_incidents_status_created_at_idx` (`status`, `created_at`),
  INDEX `payment_incidents_payer_user_id_idx` (`payer_user_id`),
  INDEX `payment_incidents_id_reserva_idx` (`id_reserva`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `payment_admin_actions` (
  `id` VARCHAR(36) NOT NULL,
  `admin_id` VARCHAR(36) NOT NULL,
  `action` VARCHAR(40) NOT NULL,
  `payment_intent_id` VARCHAR(255) NULL,
  `incident_id` VARCHAR(36) NULL,
  `target_user_id` VARCHAR(36) NULL,
  `reason` VARCHAR(500) NOT NULL,
  `result` VARCHAR(20) NOT NULL DEFAULT 'started',
  `detail` VARCHAR(500) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  INDEX `payment_admin_actions_payment_intent_id_idx` (`payment_intent_id`),
  INDEX `payment_admin_actions_target_user_id_idx` (`target_user_id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
