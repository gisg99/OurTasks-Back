ALTER TABLE zyncro.zyncro_mundo_avatar
  DROP CONSTRAINT IF EXISTS zyncro_mundo_avatar_face_fmt,
  DROP COLUMN IF EXISTS face;
