-- KiwiTasks — Oficina Virtual (Fase: KiwiCoins). Monedas virtuales del casino.
--
-- KiwiCoins son FICHAS DE DIVERSIÓN, sin valor real ni canje a dinero. Cada
-- usuario tiene una billetera que empieza en 10000. Recarga diaria: si al entrar
-- un día tu saldo quedó por debajo de 10000, vuelve a 10000 (una sola vez al día).
-- El ledger registra cada movimiento para poder cuadrar saldos y depurar.

CREATE TABLE zyncro.zyncro_mundo_wallet (
  user_id       uuid PRIMARY KEY REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  balance       bigint NOT NULL DEFAULT 10000 CHECK (balance >= 0),
  topped_up_on  date,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE zyncro.zyncro_mundo_ledger (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  delta         bigint NOT NULL,
  reason        text NOT NULL,
  balance_after bigint NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX zyncro_mundo_ledger_user_idx ON zyncro.zyncro_mundo_ledger(user_id, created_at DESC);

-- Backfill: una billetera con 10000 para cada usuario existente.
INSERT INTO zyncro.zyncro_mundo_wallet (user_id, balance)
  SELECT id, 10000 FROM zyncro.zyncro_usuarios
  ON CONFLICT (user_id) DO NOTHING;
