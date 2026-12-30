ALTER TABLE zyncro.zyncro_mundo_decor DROP CONSTRAINT zyncro_mundo_decor_decorid_fmt;
ALTER TABLE zyncro.zyncro_mundo_decor
  ADD CONSTRAINT zyncro_mundo_decor_decorid_fmt CHECK (decor_id ~ '^[a-z][a-z0-9_]{0,39}$');

DROP TABLE IF EXISTS zyncro.zyncro_mundo_asset;
