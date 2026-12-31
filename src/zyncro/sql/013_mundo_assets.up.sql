-- KiwiTasks — Oficina Virtual: librería de assets compartida.
--
-- Cada fila es un mueble (PNG) subido por un usuario y disponible para todos.
-- Los bytes del PNG se guardan en la propia DB (bytea): pocos usuarios y
-- archivos chicos (<2 MB), así no hace falta storage externo.
--   height_frac = qué tan alto se ve en el mundo (fracción de la altura del
--                 escenario); el ancho se deduce de width/height (proporción).

CREATE TABLE zyncro.zyncro_mundo_asset (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid REFERENCES zyncro.zyncro_usuarios(id) ON DELETE SET NULL,
  label       text NOT NULL,
  height_frac real NOT NULL,
  width       integer NOT NULL,
  height      integer NOT NULL,
  bytes       bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_mundo_asset_label_len   CHECK (char_length(label) BETWEEN 1 AND 60),
  CONSTRAINT zyncro_mundo_asset_hfrac_rango CHECK (height_frac > 0 AND height_frac <= 0.6),
  CONSTRAINT zyncro_mundo_asset_dim_pos     CHECK (width > 0 AND height > 0)
);

-- La decoración colocada puede referir a un asset de fábrica (slug tipo
-- "desk_01") o a uno subido (uuid con guiones). Se relaja el formato para
-- aceptar ambos.
ALTER TABLE zyncro.zyncro_mundo_decor DROP CONSTRAINT zyncro_mundo_decor_decorid_fmt;
ALTER TABLE zyncro.zyncro_mundo_decor
  ADD CONSTRAINT zyncro_mundo_decor_decorid_fmt CHECK (decor_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$');
