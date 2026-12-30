-- Zyncro — grupos de tareas / "checklists" (ampliación de RF-TSK, anotado).
--
-- Un grupo es una agrupación con título dentro de un proyecto (como un
-- checklist de Trello): junta N tareas y muestra su progreso. Una tarea
-- pertenece a 0 o 1 grupo; las que no tienen grupo viven en "Sin grupo".
--
-- Notas de diseño:
--   * La FK de zyncro_tareas es COMPUESTA (project_id, group_id) → grupos
--     (project_id, id): así la BD garantiza que una tarea nunca quede en un
--     grupo de otro proyecto. Con group_id NULL no se verifica nada (MATCH
--     SIMPLE), que es justo lo que se quiere para "Sin grupo".
--   * Queda en NO ACTION (no ON DELETE SET NULL): el ON DELETE SET NULL de una
--     FK compuesta pondría también project_id en NULL, y es NOT NULL
--     (PostgreSQL 15 permite elegir columnas, pero el objetivo es 13+). Al
--     borrar un grupo, la app desagrupa sus tareas en la misma transacción.
--     NO ACTION se verifica al final de la sentencia, así que el borrado en
--     cascada de un proyecto (tareas y grupos a la vez) sigue funcionando.
--   * `position` es numeric fraccional, igual que zyncro_tareas.position
--     (RF-TSK-07): reordenar nunca reindexa.

CREATE TABLE zyncro.zyncro_tarea_grupos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  name        text NOT NULL,
  position    numeric NOT NULL,
  created_by  uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_tarea_grupos_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT zyncro_tarea_grupos_proyecto_uq UNIQUE (project_id, id)
);
CREATE INDEX zyncro_tarea_grupos_project_idx ON zyncro.zyncro_tarea_grupos (project_id, position);
CREATE TRIGGER zyncro_tarea_grupos_updated_at BEFORE UPDATE ON zyncro.zyncro_tarea_grupos
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

ALTER TABLE zyncro.zyncro_tareas
  ADD COLUMN group_id uuid;

ALTER TABLE zyncro.zyncro_tareas
  ADD CONSTRAINT zyncro_tareas_grupo_fk
  FOREIGN KEY (project_id, group_id)
  REFERENCES zyncro.zyncro_tarea_grupos (project_id, id);

CREATE INDEX zyncro_tareas_grupo_idx ON zyncro.zyncro_tareas (group_id, number)
  WHERE group_id IS NOT NULL;
