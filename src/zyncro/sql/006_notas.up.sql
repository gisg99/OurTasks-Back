-- Zyncro — notas tipo post-it (ampliación, anotado).
--
-- Una nota es un recado corto que "solo está ahí": no es tarea ni comentario.
--
--   * visibility: 'global' (todos los usuarios activos), 'selected' (el autor
--     y las personas de zyncro_nota_destinatarios) o 'private' (solo el autor).
--     A diferencia de los proyectos, un Admin NO ve las notas privadas o
--     dirigidas de otras personas.
--   * project_id NULL = nota general. Con proyecto, además hay que tener acceso
--     a ese proyecto para verla (la regla vive en services/notes.js). Si el
--     proyecto se elimina, sus notas se van con él (como los comentarios).
--   * Borrado lógico (deleted_at): los archivos se quitan de S3 con el mismo
--     mecanismo de reintento que el resto de adjuntos (RF-ATT-06).
--   * Los adjuntos reutilizan zyncro_adjuntos con una tercera FK (note_id): el
--     CHECK de destino pasa a "exactamente uno de proyecto / tarea / nota".

CREATE TABLE zyncro.zyncro_notas (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id   uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  project_id  uuid REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  body        text NOT NULL,
  color       text NOT NULL DEFAULT 'yellow',
  visibility  text NOT NULL DEFAULT 'global',
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_notas_body_len CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
  CONSTRAINT zyncro_notas_color CHECK (color IN ('yellow', 'lilac', 'coral', 'cyan', 'green', 'pink')),
  CONSTRAINT zyncro_notas_visibility CHECK (visibility IN ('global', 'selected', 'private'))
);
CREATE INDEX zyncro_notas_recientes_idx ON zyncro.zyncro_notas (created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX zyncro_notas_project_idx ON zyncro.zyncro_notas (project_id) WHERE project_id IS NOT NULL;
CREATE TRIGGER zyncro_notas_updated_at BEFORE UPDATE ON zyncro.zyncro_notas
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_nota_destinatarios (
  note_id  uuid NOT NULL REFERENCES zyncro.zyncro_notas(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  PRIMARY KEY (note_id, user_id)
);
CREATE INDEX zyncro_nota_destinatarios_user_idx ON zyncro.zyncro_nota_destinatarios (user_id);

ALTER TABLE zyncro.zyncro_adjuntos
  ADD COLUMN note_id uuid REFERENCES zyncro.zyncro_notas(id) ON DELETE CASCADE;

ALTER TABLE zyncro.zyncro_adjuntos DROP CONSTRAINT zyncro_adjuntos_destino;
ALTER TABLE zyncro.zyncro_adjuntos
  ADD CONSTRAINT zyncro_adjuntos_destino CHECK (num_nonnulls(project_id, task_id, note_id) = 1);

CREATE INDEX zyncro_adjuntos_note_idx ON zyncro.zyncro_adjuntos (note_id) WHERE note_id IS NOT NULL;
