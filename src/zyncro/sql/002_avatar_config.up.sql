-- Zyncro — avatar diseñado (RF-USR-03 ampliado; fuera de la sección 4, anotado).
--
-- Guarda la "receta" del avatar (estilo DiceBear "micah" + opciones elegidas
-- en el editor de Mi perfil), no una imagen: el navegador lo dibuja. Orden de
-- prioridad al mostrar: avatar_url (foto propia) → avatar_config → foto de
-- GitHub → iniciales. La validación de la estructura vive en el backend
-- (services/avatar.js); aquí solo se exige que sea un objeto JSON.

ALTER TABLE zyncro.zyncro_usuarios
  ADD COLUMN avatar_config jsonb;

ALTER TABLE zyncro.zyncro_usuarios
  ADD CONSTRAINT zyncro_usuarios_avatar_config_obj
  CHECK (avatar_config IS NULL OR jsonb_typeof(avatar_config) = 'object');
