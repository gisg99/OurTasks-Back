-- Zyncro — color identificador del proyecto (ampliación de RF-PRJ, anotado).
--
-- Color principal con el que se pinta la tarjeta del proyecto y su cabecera,
-- para distinguirlo de un vistazo. Hex de 6 dígitos en minúsculas (#rrggbb).
-- NULL = sin color propio: la UI usa el color de su estatus, como antes.

ALTER TABLE zyncro.zyncro_proyectos
  ADD COLUMN color varchar(7);

ALTER TABLE zyncro.zyncro_proyectos
  ADD CONSTRAINT zyncro_proyectos_color_hex
  CHECK (color IS NULL OR color ~ '^#[0-9a-f]{6}$');
