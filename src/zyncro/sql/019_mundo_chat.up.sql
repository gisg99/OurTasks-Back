-- KiwiTasks — Oficina Virtual: historial del chat.
--
-- Antes los mensajes vivían en la memoria del servidor y se perdían en cada
-- reinicio. Es un solo hilo para todas las salas (oficina y casino). El id
-- creciente da el orden y sirve de cursor para paginar hacia atrás.

CREATE TABLE zyncro.zyncro_mundo_chat (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  text       text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now()
);
