-- KiwiTasks — Oficina Virtual (Fase 3): decoración colocada en el mundo.
--
-- Cada fila es un mueble/objeto puesto por un usuario en el piso del mundo, en
-- coordenadas normalizadas (0..1) sobre el fondo. `decor_id` es la clave del
-- asset (el catálogo vive en el front, public/world/decor). Todos ven la
-- decoración de todos; cada quien solo puede mover/borrar la suya.

CREATE TABLE zyncro.zyncro_mundo_decor (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  decor_id   text NOT NULL,
  x          real NOT NULL,
  y          real NOT NULL,
  flipped    boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_mundo_decor_decorid_fmt CHECK (decor_id ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT zyncro_mundo_decor_x_rango CHECK (x >= 0 AND x <= 1),
  CONSTRAINT zyncro_mundo_decor_y_rango CHECK (y >= 0 AND y <= 1)
);

CREATE INDEX zyncro_mundo_decor_user_idx ON zyncro.zyncro_mundo_decor(user_id);
