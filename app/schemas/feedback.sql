-- Esquema DDL de referencia para la tabla de Feedback en MySQL
USE carpooling;

CREATE TABLE IF NOT EXISTS `feedbacks` (
  `id` VARCHAR(36) NOT NULL,
  `user_id` VARCHAR(36) NULL,
  `enterprise_id` VARCHAR(36) NULL,
  `author_type` VARCHAR(20) NOT NULL DEFAULT 'user',
  `author_name` VARCHAR(255) NULL,
  `author_email` VARCHAR(255) NULL,
  `category` ENUM('bug','improvement','usability','performance','service','organization','other') NOT NULL,
  `title` VARCHAR(150) NOT NULL,
  `message` VARCHAR(1024) NOT NULL,
  `status` ENUM('submitted','received','in_progress','pending_verification','resolved','discarded') NOT NULL DEFAULT 'submitted',
  `admin_notes` TEXT NULL,
  `resolved_at` DATETIME(3) NULL,
  `user_resolution_comment` VARCHAR(1024) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `feedbacks_user_id_idx` (`user_id`),
  INDEX `feedbacks_enterprise_id_idx` (`enterprise_id`),
  INDEX `feedbacks_category_idx` (`category`),
  INDEX `feedbacks_status_idx` (`status`),
  INDEX `feedbacks_created_at_idx` (`created_at`),

  CONSTRAINT `feedbacks_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `feedbacks_enterprise_id_fkey` FOREIGN KEY (`enterprise_id`) REFERENCES `enterprises` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
