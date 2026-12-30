-- Zyncro — preparación única de la BD. Ejecutar UNA vez con dbadmin.
--
-- rj_backend_prod no tiene CREATE en la BD, así que (igual que siie y
-- maquetador) dbadmin es dueño del esquema `zyncro` y corre las migraciones;
-- la app solo lee y escribe datos.
--
-- Después de esto, como dbadmin:
--   DB_USER=dbadmin DB_PASSWORD=... node src/zyncro/scripts/migrate.js up

-- Esquema real.
CREATE SCHEMA IF NOT EXISTS zyncro;
GRANT USAGE ON SCHEMA zyncro TO rj_backend_prod;

-- Todo lo que dbadmin cree después en `zyncro` (tablas, secuencias, tipos y
-- funciones de las migraciones) queda usable por la app sin otro GRANT.
ALTER DEFAULT PRIVILEGES FOR ROLE dbadmin IN SCHEMA zyncro
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rj_backend_prod;
ALTER DEFAULT PRIVILEGES FOR ROLE dbadmin IN SCHEMA zyncro
  GRANT USAGE, SELECT ON SEQUENCES TO rj_backend_prod;

-- Esquema desechable para los tests (src/zyncro/tests); nunca guarda datos
-- reales. Lo posee dbadmin (en RDS no puede usar AUTHORIZATION rj_backend_prod
-- sin ser miembro de ese rol), pero la app tiene CREATE: los objetos que crean
-- los tests son suyos y puede borrarlos.
CREATE SCHEMA IF NOT EXISTS zyncro_test;
GRANT USAGE, CREATE ON SCHEMA zyncro_test TO rj_backend_prod;
