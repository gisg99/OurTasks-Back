-- Revierte 002_avatar_config.
ALTER TABLE zyncro.zyncro_usuarios DROP CONSTRAINT IF EXISTS zyncro_usuarios_avatar_config_obj;
ALTER TABLE zyncro.zyncro_usuarios DROP COLUMN IF EXISTS avatar_config;
