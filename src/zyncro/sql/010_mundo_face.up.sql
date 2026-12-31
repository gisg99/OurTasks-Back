-- KiwiTasks — Oficina Virtual: cara intercambiable del personaje.
--
-- Los cuerpos (body_*) se rehicieron SIN cara dibujada, así que la cara ahora
-- es una capa propia y seleccionable (face_*). Se guarda como clave de asset,
-- igual que las demás piezas; el catálogo vive en el front (public/world).

ALTER TABLE zyncro.zyncro_mundo_avatar
  ADD COLUMN face text,
  ADD CONSTRAINT zyncro_mundo_avatar_face_fmt
    CHECK (face IS NULL OR face ~ '^[a-z][a-z0-9_]{0,39}$');

-- Los avatares creados ANTES de este cambio no tienen cara, y los cuerpos ya no
-- la traen dibujada: quedarían sin rostro. Les damos una cara por defecto.
UPDATE zyncro.zyncro_mundo_avatar SET face = 'face_01' WHERE face IS NULL;
