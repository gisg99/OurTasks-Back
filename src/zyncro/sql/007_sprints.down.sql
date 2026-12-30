-- Revierte 007_sprints.
-- OJO: borra las filas de adjuntos de sprints (sin ellas no se puede restaurar
-- el CHECK original); sus objetos en S3 quedarían huérfanos bajo zyncro/sprints/.
DROP INDEX IF EXISTS zyncro.zyncro_adjuntos_sprint_task_idx;
DROP INDEX IF EXISTS zyncro.zyncro_adjuntos_sprint_idx;
DELETE FROM zyncro.zyncro_adjuntos WHERE sprint_id IS NOT NULL OR sprint_task_id IS NOT NULL;
ALTER TABLE zyncro.zyncro_adjuntos DROP CONSTRAINT IF EXISTS zyncro_adjuntos_destino;
ALTER TABLE zyncro.zyncro_adjuntos DROP COLUMN IF EXISTS sprint_task_id;
ALTER TABLE zyncro.zyncro_adjuntos DROP COLUMN IF EXISTS sprint_id;
ALTER TABLE zyncro.zyncro_adjuntos
  ADD CONSTRAINT zyncro_adjuntos_destino CHECK (num_nonnulls(project_id, task_id, note_id) = 1);
DROP TABLE IF EXISTS zyncro.zyncro_sprint_bitacora;
DROP TABLE IF EXISTS zyncro.zyncro_sprint_comentarios;
DROP TABLE IF EXISTS zyncro.zyncro_sprint_tarea_asignados;
DROP TABLE IF EXISTS zyncro.zyncro_sprint_tareas;
DROP TABLE IF EXISTS zyncro.zyncro_sprint_miembros;
DROP TABLE IF EXISTS zyncro.zyncro_sprints;
