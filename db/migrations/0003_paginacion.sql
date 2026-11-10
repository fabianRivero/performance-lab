-- 0003_paginacion.sql
-- Tabla de pedidos exclusiva para el modulo M5 (paginacion).
--
-- POR QUE UNA TABLA PROPIA
-- ----------------------
-- El seed original tiene 100 pedidos con 2 items cada uno, que es el volumen
-- exacto que necesita el modulo M1 para medir 201 vs 2 queries (1 + 100
-- items + 200 productos). Si el modulo M5 trunca la tabla `orders` para
-- sembrar su propio volumen, destruye los items y M1 deja de poder
-- medir.
--
-- La solucion es que cada modulo use sus propios datos. M5 mide paginacion
-- sobre volumen grande, que no tiene por que ser el mismo volumen que M1.
--
-- El volumen de esta tabla es mayor a proposito: para que el coste del
-- offset crezca de forma visible.

CREATE TABLE IF NOT EXISTS pagination_orders (
  id          SERIAL PRIMARY KEY,
  reference   TEXT        NOT NULL UNIQUE,
  customer_id INTEGER     NOT NULL,
  total_cents INTEGER     NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  status      TEXT        NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled'))
);

-- El indice que hace que la paginacion por cursor sea un index scan en vez
-- de un seq scan. Es el mismo indice que en produccion sostiene el cursor.
CREATE INDEX IF NOT EXISTS idx_pagination_orders_id ON pagination_orders (id);
