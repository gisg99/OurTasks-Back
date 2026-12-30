-- Zyncro — Sprints (ampliación, anotado).
--
-- Un Sprint es un trabajo corto (un par de días o semanas) con su propia lista
-- de actividades, responsables y fechas de entrega. Es un modelo TOTALMENTE
-- independiente de los proyectos: no comparte filas ni numeración con
-- zyncro_proyectos / zyncro_tareas. Las actividades de un sprint son tareas
-- completas (estatus kanban, prioridad, asignados, comentarios, adjuntos y
-- bitácora) pero en tablas propias.
--
--   * Acceso "solo participantes": el creador, el responsable (owner_id), los
--     miembros (zyncro_sprint_miembros) y los Admin. La regla vive en
--     services/sprints.js; sin acceso la API responde 404.
--   * La clave (2–6 letras) numera las actividades (QA-3) y es única entre
--     sprints; puede coincidir con la de un proyecto porque viven en rutas
--     distintas (/sprints/QA vs /projects/QA).
--   * Estatus con los mismos valores que el de proyecto, pero como text +
--     CHECK para no acoplarse a zyncro_proyecto_status.
--   * Estatus y prioridad de las actividades reutilizan los enums de tarea
--     (son catálogos, no datos de proyecto).
--   * Comentarios y bitácora en tablas propias. Los adjuntos reutilizan
--     zyncro_adjuntos con dos FK más (sprint_id, sprint_task_id) para usar el
--     mismo mecanismo de borrado/reintento en S3 (RF-ATT-06), igual que las
--     notas en la 006.

-- ── Sprints ──────────────────────────────────────────────────────────
CREATE TABLE zyncro.zyncro_sprints (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                 text NOT NULL,
  name                text NOT NULL,
  description         text NOT NULL DEFAULT '',
  status              text NOT NULL DEFAULT 'active',
  owner_id            uuid REFERENCES zyncro.zyncro_usuarios(id),
  start_date          date,
  end_date            date,
  task_seq            integer NOT NULL DEFAULT 0,
  created_by          uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_sprints_key_fmt CHECK (key ~ '^[A-Z]{2,6}$'),
  CONSTRAINT zyncro_sprints_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT zyncro_sprints_status CHECK (status IN ('not_started', 'active', 'paused', 'completed', 'archived')),
  CONSTRAINT zyncro_sprints_fechas CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date)
);
CREATE UNIQUE INDEX zyncro_sprints_key_uq ON zyncro.zyncro_sprints (key);
CREATE INDEX zyncro_sprints_owner_idx ON zyncro.zyncro_sprints (owner_id) WHERE owner_id IS NOT NULL;
CREATE TRIGGER zyncro_sprints_updated_at BEFORE UPDATE ON zyncro.zyncro_sprints
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_sprint_miembros (
  sprint_id  uuid NOT NULL REFERENCES zyncro.zyncro_sprints(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_by   uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sprint_id, user_id)
);
CREATE INDEX zyncro_sprint_miembros_user_idx ON zyncro.zyncro_sprint_miembros (user_id);

-- ── Actividades del sprint ───────────────────────────────────────────
CREATE TABLE zyncro.zyncro_sprint_tareas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sprint_id     uuid NOT NULL REFERENCES zyncro.zyncro_sprints(id) ON DELETE CASCADE,
  number        integer NOT NULL,
  title         text NOT NULL,
  description   text NOT NULL DEFAULT '',
  status        zyncro.zyncro_tarea_status NOT NULL DEFAULT 'todo',
  priority      zyncro.zyncro_tarea_prioridad NOT NULL DEFAULT 'medium',
  start_date    date,
  due_date      date,
  position      numeric NOT NULL,
  created_by    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  completed_at  timestamptz,
  deleted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_sprint_tareas_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 500),
  CONSTRAINT zyncro_sprint_tareas_fechas CHECK (start_date IS NULL OR due_date IS NULL OR due_date >= start_date),
  CONSTRAINT zyncro_sprint_tareas_completed CHECK ((status = 'done') = (completed_at IS NOT NULL)),
  CONSTRAINT zyncro_sprint_tareas_number_uq UNIQUE (sprint_id, number)
);
CREATE INDEX zyncro_sprint_tareas_board_idx ON zyncro.zyncro_sprint_tareas (sprint_id, status, position);
CREATE INDEX zyncro_sprint_tareas_due_idx ON zyncro.zyncro_sprint_tareas (due_date);
CREATE TRIGGER zyncro_sprint_tareas_updated_at BEFORE UPDATE ON zyncro.zyncro_sprint_tareas
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_sprint_tarea_asignados (
  task_id      uuid NOT NULL REFERENCES zyncro.zyncro_sprint_tareas(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  assigned_by  uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX zyncro_sprint_tarea_asignados_user_idx ON zyncro.zyncro_sprint_tarea_asignados (user_id);

-- ── Comentarios (en el sprint o en una actividad) ────────────────────
CREATE TABLE zyncro.zyncro_sprint_comentarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sprint_id   uuid REFERENCES zyncro.zyncro_sprints(id) ON DELETE CASCADE,
  task_id     uuid REFERENCES zyncro.zyncro_sprint_tareas(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  body        text NOT NULL,
  edited_at   timestamptz,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_sprint_comentarios_destino CHECK (num_nonnulls(sprint_id, task_id) = 1),
  CONSTRAINT zyncro_sprint_comentarios_body_len CHECK (char_length(body) BETWEEN 1 AND 10000)
);
CREATE INDEX zyncro_sprint_comentarios_sprint_idx ON zyncro.zyncro_sprint_comentarios (sprint_id, created_at)
  WHERE sprint_id IS NOT NULL;
CREATE INDEX zyncro_sprint_comentarios_task_idx ON zyncro.zyncro_sprint_comentarios (task_id, created_at)
  WHERE task_id IS NOT NULL;

-- ── Bitácora (solo INSERT) ───────────────────────────────────────────
CREATE TABLE zyncro.zyncro_sprint_bitacora (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sprint_id   uuid NOT NULL REFERENCES zyncro.zyncro_sprints(id) ON DELETE CASCADE,
  task_id     uuid REFERENCES zyncro.zyncro_sprint_tareas(id) ON DELETE CASCADE,
  actor_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  action      text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX zyncro_sprint_bitacora_sprint_idx ON zyncro.zyncro_sprint_bitacora (sprint_id, created_at DESC);
CREATE INDEX zyncro_sprint_bitacora_task_idx ON zyncro.zyncro_sprint_bitacora (task_id, created_at DESC)
  WHERE task_id IS NOT NULL;
-- Misma función de la 001: cualquier UPDATE lanza error.
CREATE TRIGGER zyncro_sprint_bitacora_sin_update BEFORE UPDATE ON zyncro.zyncro_sprint_bitacora
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_actividad_inmutable();

DO $$
BEGIN
  IF current_user <> 'rj_backend_prod'
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rj_backend_prod') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON zyncro.zyncro_sprint_bitacora FROM rj_backend_prod;
  END IF;
END
$$;

-- ── Adjuntos: dos destinos más ───────────────────────────────────────
ALTER TABLE zyncro.zyncro_adjuntos
  ADD COLUMN sprint_id uuid REFERENCES zyncro.zyncro_sprints(id) ON DELETE CASCADE,
  ADD COLUMN sprint_task_id uuid REFERENCES zyncro.zyncro_sprint_tareas(id) ON DELETE CASCADE;

ALTER TABLE zyncro.zyncro_adjuntos DROP CONSTRAINT zyncro_adjuntos_destino;
ALTER TABLE zyncro.zyncro_adjuntos
  ADD CONSTRAINT zyncro_adjuntos_destino
  CHECK (num_nonnulls(project_id, task_id, note_id, sprint_id, sprint_task_id) = 1);

CREATE INDEX zyncro_adjuntos_sprint_idx ON zyncro.zyncro_adjuntos (sprint_id) WHERE sprint_id IS NOT NULL;
CREATE INDEX zyncro_adjuntos_sprint_task_idx ON zyncro.zyncro_adjuntos (sprint_task_id) WHERE sprint_task_id IS NOT NULL;
