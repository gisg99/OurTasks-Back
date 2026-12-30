-- Zyncro — ajustes para migrar los proyectos de Trello (ampliación, anotado).
--
--   1. Título de tarea hasta 500 caracteres (antes 200): los ítems de checklist
--      de Trello son más largos que nuestro límite original (RF-TSK).
--   2. Estatus de proyecto "Por iniciar" (`not_started`), antes de `active`.
--      ALTER TYPE ... ADD VALUE corre dentro de la transacción de la migración
--      (PostgreSQL 12+); el valor nuevo no se usa aquí mismo, que es lo único
--      que PostgreSQL prohíbe.
--   3. Campos personalizados del proyecto: una sola columna jsonb con una lista
--      ordenada de { "label": "...", "value": "..." }. Es lista y no objeto
--      porque jsonb no conserva el orden de las llaves de un objeto.

ALTER TABLE zyncro.zyncro_tareas DROP CONSTRAINT zyncro_tareas_title_len;
ALTER TABLE zyncro.zyncro_tareas
  ADD CONSTRAINT zyncro_tareas_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 500);

ALTER TYPE zyncro.zyncro_proyecto_status ADD VALUE 'not_started' BEFORE 'active';

ALTER TABLE zyncro.zyncro_proyectos
  ADD COLUMN custom_fields jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE zyncro.zyncro_proyectos
  ADD CONSTRAINT zyncro_proyectos_custom_fields_lista
  CHECK (jsonb_typeof(custom_fields) = 'array');
