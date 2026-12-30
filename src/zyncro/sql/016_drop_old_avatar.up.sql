-- 016: elimina el sistema de avatar viejo (foto por URL + avatar diseñado
-- DiceBear). La foto de perfil ahora es la CARA del personaje de la Oficina
-- Virtual (tabla zyncro_mundo_avatar), que el front dibuja.
ALTER TABLE zyncro.zyncro_usuarios DROP CONSTRAINT IF EXISTS zyncro_usuarios_avatar_config_obj;
ALTER TABLE zyncro.zyncro_usuarios DROP COLUMN IF EXISTS avatar_config;
ALTER TABLE zyncro.zyncro_usuarios DROP COLUMN IF EXISTS avatar_url;
