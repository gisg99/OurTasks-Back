-- KiwiTasks — Oficina Virtual: color para ropa y zapatos.
--
-- Algunas prendas y tenis se dibujaron en GRIS y se pueden teñir al color que
-- elija el usuario (igual que el cabello, que ya tenía hair_color). El front
-- decide qué piezas son teñibles (flag `tintable` del manifest); aquí solo se
-- guarda y valida el color en formato #RRGGBB.

ALTER TABLE zyncro.zyncro_mundo_avatar
  ADD COLUMN clothes_color text,
  ADD COLUMN shoes_color   text,
  ADD CONSTRAINT zyncro_mundo_avatar_clothescolor_fmt
    CHECK (clothes_color IS NULL OR clothes_color ~ '^#[0-9a-fA-F]{6}$'),
  ADD CONSTRAINT zyncro_mundo_avatar_shoescolor_fmt
    CHECK (shoes_color IS NULL OR shoes_color ~ '^#[0-9a-fA-F]{6}$');
