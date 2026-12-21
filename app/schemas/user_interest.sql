-- Esquema DDL de referencia para los intereses (tags) de usuario usados por el feed "Descubrir"
USE carpooling;

CREATE TABLE IF NOT EXISTS `user_interests` (
  `user_id` VARCHAR(36) NOT NULL,
  `tag_id` INT NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`user_id`, `tag_id`),
  INDEX `user_interests_tag_id_idx` (`tag_id`),

  CONSTRAINT `user_interests_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `user_interests_tag_id_fkey` FOREIGN KEY (`tag_id`) REFERENCES `tags` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
