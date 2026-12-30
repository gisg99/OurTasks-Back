-- Revierte 005_importacion_trello.
--
-- OJO: pierde datos. Los títulos de más de 200 caracteres se recortan, los
-- proyectos "Por iniciar" pasan a "Activo" y los campos personalizados se borran.

ALTER TABLE zyncro.zyncro_proyectos DROP CONSTRAINT IF EXISTS zyncro_proyectos_custom_fields_lista;
ALTER TABLE zyncro.zyncro_proyectos DROP COLUMN IF EXISTS custom_fields;

-- Un valor de enum no se puede quitar: se recrea el tipo sin `not_started`.
ALTER TABLE zyncro.zyncro_proyectos ALTER COLUMN status DROP DEFAULT;
ALTER TABLE zyncro.zyncro_proyectos ALTER COLUMN status TYPE text USING status::text;
UPDATE zyncro.zyncro_proyectos SET status = 'active' WHERE status = 'not_started';
DROP TYPE zyncro.zyncro_proyecto_status;
CREATE TYPE zyncro.zyncro_proyecto_status AS ENUM ('active', 'paused', 'completed', 'archived');
ALTER TABLE zyncro.zyncro_proyectos
  ALTER COLUMN status TYPE zyncro.zyncro_proyecto_status USING status::zyncro.zyncro_proyecto_status;
ALTER TABLE zyncro.zyncro_proyectos ALTER COLUMN status SET DEFAULT 'active';

UPDATE zyncro.zyncro_tareas SET title = left(btrim(title), 200) WHERE char_length(btrim(title)) > 200;
ALTER TABLE zyncro.zyncro_tareas DROP CONSTRAINT zyncro_tareas_title_len;
ALTER TABLE zyncro.zyncro_tareas
  ADD CONSTRAINT zyncro_tareas_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 200);
