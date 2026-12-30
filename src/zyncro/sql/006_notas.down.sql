-- Revierte 006_notas.
-- OJO: borra las filas de adjuntos de notas (sin ellas no se puede restaurar
-- el CHECK original); sus objetos en S3 quedarían huérfanos bajo zyncro/notes/.
DROP INDEX IF EXISTS zyncro.zyncro_adjuntos_note_idx;
DELETE FROM zyncro.zyncro_adjuntos WHERE note_id IS NOT NULL;
ALTER TABLE zyncro.zyncro_adjuntos DROP CONSTRAINT IF EXISTS zyncro_adjuntos_destino;
ALTER TABLE zyncro.zyncro_adjuntos DROP COLUMN IF EXISTS note_id;
ALTER TABLE zyncro.zyncro_adjuntos
  ADD CONSTRAINT zyncro_adjuntos_destino CHECK (num_nonnulls(project_id, task_id) = 1);
DROP TABLE IF EXISTS zyncro.zyncro_nota_destinatarios;
DROP TABLE IF EXISTS zyncro.zyncro_notas;
