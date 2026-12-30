-- Zyncro — Agenda (ampliación): reuniones con horario, integrantes, liga y
-- comentarios.
--
--   * Acceso "solo participantes": quien la crea, sus integrantes y los Admin.
--     La regla vive en services/meetings.js; sin acceso la API responde 404.
--   * El horario son instantes (timestamptz): cada quien lo ve en su zona.
--   * El proyecto es opcional y solo informativo: no da acceso a la reunión.
--     Si el proyecto se elimina, la reunión se conserva sin él.
--   * Comentarios en tabla propia, igual que los de sprints (007).

CREATE TABLE zyncro.zyncro_reuniones (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text NOT NULL,
  reason      text NOT NULL DEFAULT '',
  link        text NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  project_id  uuid REFERENCES zyncro.zyncro_proyectos(id) ON DELETE SET NULL,
  created_by  uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_reuniones_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  CONSTRAINT zyncro_reuniones_reason_len CHECK (char_length(reason) <= 5000),
  CONSTRAINT zyncro_reuniones_link_https CHECK (link ~ '^https://' AND char_length(link) <= 2000),
  CONSTRAINT zyncro_reuniones_horario CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '24 hours')
);
CREATE INDEX zyncro_reuniones_starts_idx ON zyncro.zyncro_reuniones (starts_at);
CREATE INDEX zyncro_reuniones_project_idx ON zyncro.zyncro_reuniones (project_id) WHERE project_id IS NOT NULL;
CREATE TRIGGER zyncro_reuniones_updated_at BEFORE UPDATE ON zyncro.zyncro_reuniones
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_reunion_integrantes (
  meeting_id  uuid NOT NULL REFERENCES zyncro.zyncro_reuniones(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_by    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (meeting_id, user_id)
);
CREATE INDEX zyncro_reunion_integrantes_user_idx ON zyncro.zyncro_reunion_integrantes (user_id);

CREATE TABLE zyncro.zyncro_reunion_comentarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  meeting_id  uuid NOT NULL REFERENCES zyncro.zyncro_reuniones(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  body        text NOT NULL,
  edited_at   timestamptz,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_reunion_comentarios_body_len CHECK (char_length(body) BETWEEN 1 AND 10000)
);
CREATE INDEX zyncro_reunion_comentarios_meeting_idx ON zyncro.zyncro_reunion_comentarios (meeting_id, created_at);
