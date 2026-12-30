-- Revierte 004_tarea_grupos.
ALTER TABLE zyncro.zyncro_tareas DROP CONSTRAINT IF EXISTS zyncro_tareas_grupo_fk;
DROP INDEX IF EXISTS zyncro.zyncro_tareas_grupo_idx;
ALTER TABLE zyncro.zyncro_tareas DROP COLUMN IF EXISTS group_id;
DROP TABLE IF EXISTS zyncro.zyncro_tarea_grupos;
