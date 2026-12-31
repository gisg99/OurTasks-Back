-- KiwiTasks — Oficina Virtual: orden de capas manual para la decoración.
--
-- Hasta ahora el z-index se derivaba solo de `y` (profundidad). `z` permite al
-- usuario fijar su propia jerarquía: el render usa z como capa principal e y
-- como desempate. Default 0 = comportamiento anterior (solo por y).

ALTER TABLE zyncro.zyncro_mundo_decor ADD COLUMN z integer NOT NULL DEFAULT 0;
