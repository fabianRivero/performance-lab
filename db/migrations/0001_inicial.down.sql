-- Rollback de 0001_inicial.sql
--
-- Se elimina en orden INVERSO al de creacion, por las dependencias de FK.
-- Primero las tablas que referencian a otras, despues las referenciadas.

DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS inventory;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS customers;

-- Las extensiones no se eliminan: pueden ser usadas por otras bases de datos
-- del mismo servidor de Postgres.
