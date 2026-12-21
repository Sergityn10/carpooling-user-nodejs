-- Referencia DDL (equivalente a `npm run prisma:push`) para las predicciones de eventos.

CREATE TABLE IF NOT EXISTS event_predictions (
  id                   VARCHAR(36)  NOT NULL,
  event_id             VARCHAR(36)  NOT NULL,
  event_kind           VARCHAR(30)  NOT NULL,
  target               VARCHAR(50)  NOT NULL,
  horizon_days         DOUBLE       NOT NULL,
  value                DOUBLE       NOT NULL,
  p10                  DOUBLE       NOT NULL,
  p90                  DOUBLE       NOT NULL,
  current_participants INT          NOT NULL DEFAULT 0,
  model_type           VARCHAR(50)  NOT NULL,
  model_version        VARCHAR(50)  NOT NULL,
  created_at           DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX event_predictions_event_id_target_created_at_idx (event_id, target, created_at),
  INDEX event_predictions_created_at_idx (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_participation_log (
  id         BIGINT       NOT NULL AUTO_INCREMENT,
  event_id   VARCHAR(36)  NOT NULL,
  event_kind VARCHAR(30)  NOT NULL,
  user_id    VARCHAR(36)  NOT NULL,
  action     VARCHAR(10)  NOT NULL,
  at         DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX event_participation_log_event_id_at_idx (event_id, at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
