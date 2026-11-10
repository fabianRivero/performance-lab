-- 0002_idempotencia.sql
-- Tabla de registros de idempotencia para el modulo M3.
--
-- Una fila por clave de idempotencia. Guarda el resultado de la primera
-- ejecucion para que los reintentos lo recuperen sin cobrar de nuevo.
--
-- NOTA SOBRE LAS COLUMNAS NULL:
-- `payment_id`, `status`, `amount_cents` y `currency` son NULLABLES a
-- proposito. Una fila con esas columnas en NULL significa "clave reservada,
-- operacion en curso": el registro existe pero todavia no hay resultado que
-- devolver. El modo optimizado reserva la clave ANTES de cobrar, asi que esa
-- es la forma normal de una operacion en vuelo.
--
-- Si fueran NOT NULL, el modo optimizado no podria reservar antes de tener
-- el resultado, que es justamente lo que hace que la reserva sea atomica.

CREATE TABLE IF NOT EXISTS idempotency_records (
  key          TEXT PRIMARY KEY,
  fingerprint  TEXT        NOT NULL,
  payment_id   TEXT,
  status       TEXT CHECK (status IN ('succeeded', 'failed')),
  amount_cents INTEGER     CHECK (amount_cents IS NULL OR amount_cents >= 0),
  currency     TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Coherencia del estado: o la operacion esta completa, o esta reservada.
  CONSTRAINT idempotency_records_state_consistent CHECK (
    (payment_id IS NULL AND status IS NULL AND amount_cents IS NULL AND currency IS NULL)
    OR
    (payment_id IS NOT NULL AND status IS NOT NULL AND amount_cents IS NOT NULL AND currency IS NOT NULL)
  )
);

-- Indice para las consultas de limpieza por antiguedad: los registros de
-- idempotencia se purgan despues de un TTL largo (un proveedor puede
-- reintentar durante dias, no minutos).
CREATE INDEX IF NOT EXISTS idx_idempotency_records_created_at
  ON idempotency_records (created_at);
