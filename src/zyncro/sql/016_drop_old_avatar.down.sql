-- Revierte 016: restaura las columnas del avatar viejo (vacías).
ALTER TABLE zyncro.zyncro_usuarios ADD COLUMN IF NOT EXISTS avatar_url text;
ALTER TABLE zyncro.zyncro_usuarios ADD COLUMN IF NOT EXISTS avatar_config jsonb;
ALTER TABLE zyncro.zyncro_usuarios
  ADD CONSTRAINT zyncro_usuarios_avatar_config_obj
  CHECK (avatar_config IS NULL OR jsonb_typeof(avatar_config) = 'object');
