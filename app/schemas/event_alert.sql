-- Esquema DDL de referencia para las alertas de eventos
USE carpooling;

CREATE TABLE IF NOT EXISTS `event_alerts` (
  `id` VARCHAR(36) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `type` ENUM('TAG','ZONE','ORGANIZER') NOT NULL,
  `tag_id` INT NULL,
  `organizer_id` VARCHAR(36) NULL,
  `center_lat` DECIMAL(10,7) NULL,
  `center_lng` DECIMAL(10,7) NULL,
  `radius_km` DOUBLE NULL,
  `min_lat` DECIMAL(10,7) NULL,
  `max_lat` DECIMAL(10,7) NULL,
  `min_lng` DECIMAL(10,7) NULL,
  `max_lng` DECIMAL(10,7) NULL,
  `label` VARCHAR(255) NULL,
  `active` BOOLEAN NOT NULL DEFAULT TRUE,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `event_alerts_type_active_tag_id_idx` (`type`, `active`, `tag_id`),
  INDEX `event_alerts_type_active_organizer_id_idx` (`type`, `active`, `organizer_id`),
  INDEX `event_alerts_type_active_min_lat_max_lat_idx` (`type`, `active`, `min_lat`, `max_lat`),
  INDEX `event_alerts_user_id_idx` (`user_id`),

  CONSTRAINT `event_alerts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `event_alerts_tag_id_fkey` FOREIGN KEY (`tag_id`) REFERENCES `tags` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `event_alert_dispatches` (
  `event_id` VARCHAR(36) NOT NULL,
  `event_type` VARCHAR(30) NOT NULL,
  `recipients` INT NOT NULL DEFAULT 0,
  `dispatched_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`event_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
