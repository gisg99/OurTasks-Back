-- KiwiTasks — Oficina Virtual (Fase 1): apariencia del personaje por usuario y
-- asignación de los 8 cubículos del mundo.
--
--   * mundo_avatar: una fila por usuario con las piezas elegidas (paper-doll).
--     Las piezas se guardan como claves de asset (p. ej. 'hair_03'); el catálogo
--     real vive en el front (public/world + manifest.json). Aquí solo se valida
--     el formato, no la existencia del archivo.
--   * mundo_cubiculos: los 8 lugares del mundo (slot 1..8), uno por usuario.
--     Se usará al entrar al mundo (Fase 2); se crea aquí para dejarlo listo.

CREATE TABLE zyncro.zyncro_mundo_avatar (
  user_id     uuid PRIMARY KEY REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  body        text NOT NULL DEFAULT 'body_01',
  hair        text,
  clothes     text,
  shoes       text,
  hair_color  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_mundo_avatar_body_fmt   CHECK (body ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT zyncro_mundo_avatar_hair_fmt   CHECK (hair IS NULL OR hair ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT zyncro_mundo_avatar_clothes_fmt CHECK (clothes IS NULL OR clothes ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT zyncro_mundo_avatar_shoes_fmt  CHECK (shoes IS NULL OR shoes ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT zyncro_mundo_avatar_haircolor_fmt CHECK (hair_color IS NULL OR hair_color ~ '^#[0-9a-fA-F]{6}$')
);
CREATE TRIGGER zyncro_mundo_avatar_updated_at BEFORE UPDATE ON zyncro.zyncro_mundo_avatar
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_mundo_cubiculos (
  slot        int PRIMARY KEY,
  user_id     uuid NOT NULL UNIQUE REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_mundo_cubiculos_slot_rango CHECK (slot BETWEEN 1 AND 8)
);
