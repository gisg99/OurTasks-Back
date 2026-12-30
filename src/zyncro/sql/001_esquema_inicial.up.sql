-- Zyncro — esquema inicial (Requerimientos v1, sección 4).
--
-- Todo vive en el esquema `zyncro` con prefijo `zyncro_` (RNF-INT-07). No toca
-- objetos de otros módulos. Lo aplica src/zyncro/scripts/migrate.js, que lleva
-- el control en zyncro.zyncro_migraciones; también puede correrse a mano con
-- psql. PostgreSQL 13+ (gen_random_uuid nativo).
--
-- Campos y tablas fuera de la sección 4 (anotados según "Reglas para el agente"):
--   * zyncro_usuarios.password_hash es NULL mientras el invitado no acepta.
--   * zyncro_sesiones.last_seen_at: para la expiración por inactividad (RF-AUTH-03).
--   * zyncro_tokens_auth.created_at: auditoría del link generado.
--   * zyncro_adjuntos.storage_deleted_at: reintento de DeleteObject en S3 (RF-ATT-06).
--   * zyncro_intentos_login: bloqueo por intentos persistente (RF-AUTH-06).
--   * zyncro_migraciones (la crea el runner): control de versiones del esquema.

-- El esquema lo crea un dbadmin (el usuario de la app no tiene CREATE en la BD);
-- aquí solo se crea si falta y quien migra tiene permiso.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'zyncro') THEN
    CREATE SCHEMA zyncro;
  END IF;
END
$$;

-- ── Enums ────────────────────────────────────────────────────────────
CREATE TYPE zyncro.zyncro_usuario_rol AS ENUM ('admin', 'member');
CREATE TYPE zyncro.zyncro_token_tipo AS ENUM ('invite', 'reset');
CREATE TYPE zyncro.zyncro_proyecto_status AS ENUM ('active', 'paused', 'completed', 'archived');
CREATE TYPE zyncro.zyncro_proyecto_visibilidad AS ENUM ('global', 'private');
CREATE TYPE zyncro.zyncro_repo_provider AS ENUM ('github', 'gitlab', 'bitbucket', 'other');
CREATE TYPE zyncro.zyncro_tarea_status AS ENUM ('todo', 'in_progress', 'in_review', 'done', 'blocked');
CREATE TYPE zyncro.zyncro_tarea_prioridad AS ENUM ('low', 'medium', 'high', 'urgent');

-- ── updated_at automático ────────────────────────────────────────────
CREATE FUNCTION zyncro.zyncro_set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ── Usuarios y autenticación ─────────────────────────────────────────
CREATE TABLE zyncro.zyncro_usuarios (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            text NOT NULL,
  password_hash    text,
  name             text NOT NULL,
  birth_date       date,
  github_username  text,
  avatar_url       text,
  role             zyncro.zyncro_usuario_rol NOT NULL DEFAULT 'member',
  is_active        boolean NOT NULL DEFAULT true,
  last_login_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_usuarios_name_len CHECK (char_length(name) BETWEEN 2 AND 100),
  -- Equivalente a la regex de RF-USR-02 (Postgres no soporta lookahead).
  CONSTRAINT zyncro_usuarios_github_fmt CHECK (
    github_username IS NULL
    OR (char_length(github_username) <= 39 AND github_username ~ '^[A-Za-z0-9](-?[A-Za-z0-9])*$')
  )
);
CREATE UNIQUE INDEX zyncro_usuarios_email_uq ON zyncro.zyncro_usuarios (lower(email));
CREATE UNIQUE INDEX zyncro_usuarios_github_uq ON zyncro.zyncro_usuarios (lower(github_username))
  WHERE github_username IS NOT NULL;
CREATE TRIGGER zyncro_usuarios_updated_at BEFORE UPDATE ON zyncro.zyncro_usuarios
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_sesiones (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  token_hash    text NOT NULL,
  ip            text,
  user_agent    text,
  expires_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX zyncro_sesiones_token_hash_uq ON zyncro.zyncro_sesiones (token_hash);
CREATE INDEX zyncro_sesiones_user_idx ON zyncro.zyncro_sesiones (user_id);

CREATE TABLE zyncro.zyncro_tokens_auth (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  type        zyncro.zyncro_token_tipo NOT NULL,
  token_hash  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX zyncro_tokens_auth_hash_uq ON zyncro.zyncro_tokens_auth (token_hash);
CREATE INDEX zyncro_tokens_auth_user_idx ON zyncro.zyncro_tokens_auth (user_id, type);

CREATE TABLE zyncro.zyncro_intentos_login (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email       text NOT NULL,
  ip          text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX zyncro_intentos_login_lookup_idx
  ON zyncro.zyncro_intentos_login (lower(email), ip, created_at DESC);

-- ── Proyectos ────────────────────────────────────────────────────────
CREATE TABLE zyncro.zyncro_proyectos (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                 text NOT NULL,
  name                text NOT NULL,
  description         text NOT NULL DEFAULT '',
  client_name         varchar(150),
  status              zyncro.zyncro_proyecto_status NOT NULL DEFAULT 'active',
  visibility          zyncro.zyncro_proyecto_visibilidad NOT NULL DEFAULT 'private',
  url_production      text,
  url_staging         text,
  start_date          date,
  end_date_tentative  date,
  task_seq            integer NOT NULL DEFAULT 0,
  created_by          uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_proyectos_key_fmt CHECK (key ~ '^[A-Z]{2,6}$'),
  CONSTRAINT zyncro_proyectos_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  CONSTRAINT zyncro_proyectos_client_fmt CHECK (
    client_name IS NULL
    OR (char_length(client_name) BETWEEN 1 AND 150 AND client_name = btrim(client_name))
  ),
  CONSTRAINT zyncro_proyectos_url_prod_https CHECK (url_production IS NULL OR url_production ~ '^https://'),
  CONSTRAINT zyncro_proyectos_url_stg_https CHECK (url_staging IS NULL OR url_staging ~ '^https://'),
  CONSTRAINT zyncro_proyectos_fechas CHECK (
    start_date IS NULL OR end_date_tentative IS NULL OR end_date_tentative >= start_date
  )
);
CREATE UNIQUE INDEX zyncro_proyectos_key_uq ON zyncro.zyncro_proyectos (key);
CREATE INDEX zyncro_proyectos_client_idx ON zyncro.zyncro_proyectos (lower(client_name));
CREATE TRIGGER zyncro_proyectos_updated_at BEFORE UPDATE ON zyncro.zyncro_proyectos
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_proyecto_miembros (
  project_id  uuid NOT NULL REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_by    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX zyncro_proyecto_miembros_user_idx ON zyncro.zyncro_proyecto_miembros (user_id);

CREATE TABLE zyncro.zyncro_proyecto_repositorios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  label       text NOT NULL,
  url         text NOT NULL,
  provider    zyncro.zyncro_repo_provider NOT NULL DEFAULT 'other',
  CONSTRAINT zyncro_proyecto_repositorios_url_https CHECK (url ~ '^https://'),
  CONSTRAINT zyncro_proyecto_repositorios_uq UNIQUE (project_id, url)
);

-- ── Tareas ───────────────────────────────────────────────────────────
CREATE TABLE zyncro.zyncro_tareas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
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
  CONSTRAINT zyncro_tareas_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  CONSTRAINT zyncro_tareas_fechas CHECK (start_date IS NULL OR due_date IS NULL OR due_date >= start_date),
  CONSTRAINT zyncro_tareas_completed CHECK ((status = 'done') = (completed_at IS NOT NULL)),
  CONSTRAINT zyncro_tareas_number_uq UNIQUE (project_id, number)
);
CREATE INDEX zyncro_tareas_board_idx ON zyncro.zyncro_tareas (project_id, status, position);
CREATE INDEX zyncro_tareas_due_idx ON zyncro.zyncro_tareas (due_date);
CREATE TRIGGER zyncro_tareas_updated_at BEFORE UPDATE ON zyncro.zyncro_tareas
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_set_updated_at();

CREATE TABLE zyncro.zyncro_tarea_asignados (
  task_id      uuid NOT NULL REFERENCES zyncro.zyncro_tareas(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  assigned_by  uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX zyncro_tarea_asignados_user_idx ON zyncro.zyncro_tarea_asignados (user_id);

-- ── Comentarios y adjuntos (FK doble con CHECK de exactamente una) ───
CREATE TABLE zyncro.zyncro_comentarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  task_id     uuid REFERENCES zyncro.zyncro_tareas(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  body        text NOT NULL,
  edited_at   timestamptz,
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_comentarios_destino CHECK (num_nonnulls(project_id, task_id) = 1),
  CONSTRAINT zyncro_comentarios_body_len CHECK (char_length(body) BETWEEN 1 AND 10000)
);
CREATE INDEX zyncro_comentarios_project_idx ON zyncro.zyncro_comentarios (project_id, created_at)
  WHERE project_id IS NOT NULL;
CREATE INDEX zyncro_comentarios_task_idx ON zyncro.zyncro_comentarios (task_id, created_at)
  WHERE task_id IS NOT NULL;

CREATE TABLE zyncro.zyncro_adjuntos (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  task_id             uuid REFERENCES zyncro.zyncro_tareas(id) ON DELETE CASCADE,
  uploaded_by         uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  original_name       text NOT NULL,
  storage_key         text NOT NULL,
  mime_type           text NOT NULL,
  size_bytes          bigint NOT NULL,
  deleted_at          timestamptz,
  storage_deleted_at  timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT zyncro_adjuntos_destino CHECK (num_nonnulls(project_id, task_id) = 1),
  CONSTRAINT zyncro_adjuntos_size CHECK (size_bytes > 0 AND size_bytes <= 26214400)
);
CREATE UNIQUE INDEX zyncro_adjuntos_storage_key_uq ON zyncro.zyncro_adjuntos (storage_key);
CREATE INDEX zyncro_adjuntos_project_idx ON zyncro.zyncro_adjuntos (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX zyncro_adjuntos_task_idx ON zyncro.zyncro_adjuntos (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX zyncro_adjuntos_pendientes_s3_idx ON zyncro.zyncro_adjuntos (deleted_at)
  WHERE deleted_at IS NOT NULL AND storage_deleted_at IS NULL;

-- ── Bitácora (solo INSERT) ───────────────────────────────────────────
CREATE TABLE zyncro.zyncro_actividad (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  uuid NOT NULL REFERENCES zyncro.zyncro_proyectos(id) ON DELETE CASCADE,
  task_id     uuid REFERENCES zyncro.zyncro_tareas(id) ON DELETE CASCADE,
  actor_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id),
  action      text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX zyncro_actividad_project_idx ON zyncro.zyncro_actividad (project_id, created_at DESC);
CREATE INDEX zyncro_actividad_task_idx ON zyncro.zyncro_actividad (task_id, created_at DESC)
  WHERE task_id IS NOT NULL;

-- RF-ACT-02: nunca edición. El DELETE queda permitido solo para que funcione
-- el borrado en cascada de un proyecto; la app nunca borra filas de aquí.
CREATE FUNCTION zyncro.zyncro_actividad_inmutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'zyncro_actividad es de solo inserción';
END;
$$;
CREATE TRIGGER zyncro_actividad_sin_update BEFORE UPDATE ON zyncro.zyncro_actividad
  FOR EACH ROW EXECUTE FUNCTION zyncro.zyncro_actividad_inmutable();

-- Además, el usuario de la app no puede editar ni borrar la bitácora. Las FK
-- con ON DELETE CASCADE corren con permisos del dueño, así que el borrado en
-- cascada sigue funcionando. Se omite cuando migra la propia app (esquema de
-- tests, donde la app es dueña).
DO $$
BEGIN
  IF current_user <> 'rj_backend_prod'
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rj_backend_prod') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON zyncro.zyncro_actividad FROM rj_backend_prod;
  END IF;
END
$$;
