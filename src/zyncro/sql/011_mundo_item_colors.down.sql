ALTER TABLE zyncro.zyncro_mundo_avatar
  DROP CONSTRAINT IF EXISTS zyncro_mundo_avatar_clothescolor_fmt,
  DROP CONSTRAINT IF EXISTS zyncro_mundo_avatar_shoescolor_fmt,
  DROP COLUMN IF EXISTS clothes_color,
  DROP COLUMN IF EXISTS shoes_color;
