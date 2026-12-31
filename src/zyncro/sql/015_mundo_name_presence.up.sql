-- KiwiTasks — Oficina Virtual: color del nombre + presencia persistida.
--
--   name_color  → color elegido para el tag del nombre del personaje.
--   last_x/y/facing/last_seen → última posición y momento de conexión, para
--   mostrar a los usuarios desconectados como "fantasmas" donde se quedaron.

ALTER TABLE zyncro.zyncro_mundo_avatar ADD COLUMN name_color  text;
ALTER TABLE zyncro.zyncro_mundo_avatar ADD COLUMN last_x      real;
ALTER TABLE zyncro.zyncro_mundo_avatar ADD COLUMN last_y      real;
ALTER TABLE zyncro.zyncro_mundo_avatar ADD COLUMN last_facing text;
ALTER TABLE zyncro.zyncro_mundo_avatar ADD COLUMN last_seen   timestamptz;

ALTER TABLE zyncro.zyncro_mundo_avatar
  ADD CONSTRAINT zyncro_mundo_avatar_name_color_fmt
  CHECK (name_color IS NULL OR name_color ~ '^#[0-9a-fA-F]{6}$');
