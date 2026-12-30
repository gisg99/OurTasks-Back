-- Revierte 001_esquema_inicial. Borra TODOS los datos de Zyncro.
-- No borra el esquema `zyncro` (ahí vive zyncro_migraciones).

DROP TABLE IF EXISTS zyncro.zyncro_actividad;
DROP TABLE IF EXISTS zyncro.zyncro_adjuntos;
DROP TABLE IF EXISTS zyncro.zyncro_comentarios;
DROP TABLE IF EXISTS zyncro.zyncro_tarea_asignados;
DROP TABLE IF EXISTS zyncro.zyncro_tareas;
DROP TABLE IF EXISTS zyncro.zyncro_proyecto_repositorios;
DROP TABLE IF EXISTS zyncro.zyncro_proyecto_miembros;
DROP TABLE IF EXISTS zyncro.zyncro_proyectos;
DROP TABLE IF EXISTS zyncro.zyncro_intentos_login;
DROP TABLE IF EXISTS zyncro.zyncro_tokens_auth;
DROP TABLE IF EXISTS zyncro.zyncro_sesiones;
DROP TABLE IF EXISTS zyncro.zyncro_usuarios;

DROP FUNCTION IF EXISTS zyncro.zyncro_actividad_inmutable();
DROP FUNCTION IF EXISTS zyncro.zyncro_set_updated_at();

DROP TYPE IF EXISTS zyncro.zyncro_tarea_prioridad;
DROP TYPE IF EXISTS zyncro.zyncro_tarea_status;
DROP TYPE IF EXISTS zyncro.zyncro_repo_provider;
DROP TYPE IF EXISTS zyncro.zyncro_proyecto_visibilidad;
DROP TYPE IF EXISTS zyncro.zyncro_proyecto_status;
DROP TYPE IF EXISTS zyncro.zyncro_token_tipo;
DROP TYPE IF EXISTS zyncro.zyncro_usuario_rol;
