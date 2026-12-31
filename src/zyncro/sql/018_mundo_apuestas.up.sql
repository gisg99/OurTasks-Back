-- KiwiTasks — Casino: apuestas EN JUEGO (blackjack y, después, poker).
--
-- Al apostar, las fichas salen de la billetera y queda una fila aquí; al pagar
-- la mano, la fila se borra en la misma transacción que abona el premio. Así
-- cada apuesta se resuelve UNA sola vez, y si el servidor muere a media mano
-- las filas huérfanas permiten devolver las fichas.

CREATE TABLE zyncro.zyncro_mundo_apuestas (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES zyncro.zyncro_usuarios(id) ON DELETE CASCADE,
  juego      text NOT NULL,
  amount     bigint NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX zyncro_mundo_apuestas_created_idx ON zyncro.zyncro_mundo_apuestas(created_at);
