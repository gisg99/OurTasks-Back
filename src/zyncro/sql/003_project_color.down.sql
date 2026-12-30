-- Revierte 003_project_color.
ALTER TABLE zyncro.zyncro_proyectos DROP CONSTRAINT IF EXISTS zyncro_proyectos_color_hex;
ALTER TABLE zyncro.zyncro_proyectos DROP COLUMN IF EXISTS color;
