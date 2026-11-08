-- 0001_inicial.sql
-- Esquema base del Performance Lab.
--
-- Este esquema existe para que los modulos del benchmark tengan datos con la
-- forma y el volumen reales: el modulo N+1 necesita relaciones 1-N reales
-- (100 entidades con relaciones), y el modulo de concurrencia necesita stock
-- con una fila por producto.
--
-- ORDEN DE CREACION: las tablas se crean de la mas dependiente a la menos
-- dependiente, porque las FKs se validan en el momento del CREATE.

-- Entidad "padre" del N+1. Sin dependencias.
CREATE TABLE IF NOT EXISTS customers (
  id    SERIAL PRIMARY KEY,
  name  TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE
);

-- Catalogo de productos. Sin dependencias.
CREATE TABLE IF NOT EXISTS products (
  id          SERIAL PRIMARY KEY,
  sku         TEXT        NOT NULL UNIQUE,
  name        TEXT        NOT NULL,
  price_cents INTEGER     NOT NULL CHECK (price_cents >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tabla del modulo de concurrencia (M2): el stock que se descuenta.
-- El CONSTRAINT de stock >= 0 es la red de seguridad que el modo naive
-- no respeta (hace UPDATE sin condicion) y el modo optimizado si.
CREATE TABLE IF NOT EXISTS inventory (
  product_id INTEGER PRIMARY KEY REFERENCES products (id),
  stock      INTEGER NOT NULL DEFAULT 0,
  version    INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT inventory_stock_non_negative CHECK (stock >= 0)
);

-- Entidad "padre" del N+1: tiene muchas relaciones.
CREATE TABLE IF NOT EXISTS orders (
  id          SERIAL PRIMARY KEY,
  reference   TEXT        NOT NULL UNIQUE,
  customer_id INTEGER     NOT NULL REFERENCES customers (id),
  total_cents INTEGER     NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  status      TEXT        NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Entidad "hija" del N+1: la que se carga de forma lazy (N+1).
CREATE TABLE IF NOT EXISTS order_items (
  id         SERIAL PRIMARY KEY,
  order_id   INTEGER     NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id INTEGER     NOT NULL REFERENCES products (id),
  quantity   INTEGER     NOT NULL CHECK (quantity > 0),
  unit_cents INTEGER     NOT NULL CHECK (unit_cents >= 0)
);

-- ---------------------------------------------------------------------------
-- Indices
-- ---------------------------------------------------------------------------

-- El modulo N+1 optimizado usa JOIN por order_id: sin indice es un seq scan
-- por cada order, y con indice es un index scan. Este indice ES la diferencia
-- que el benchmark mide.
CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders (customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at DESC);

-- ---------------------------------------------------------------------------
-- Extensiones utiles para el benchmark
-- ---------------------------------------------------------------------------

-- pg_stat_statements permite contar y medir queries reales. Requiere
-- shared_preload_libraries; si no esta disponible, el benchmark funciona
-- igual con su contador interno.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
