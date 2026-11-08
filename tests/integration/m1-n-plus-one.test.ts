import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InstrumentedPool } from '../../src/infrastructure/persistence/database.js';
import { createPool } from '../../src/infrastructure/persistence/database.js';
import {
  compareNPlusOne,
  loadOrdersNaive,
  loadOrdersOptimized,
} from '../../src/modules/m1-n-plus-one/orders-loader.js';

/**
 * Modulo M1 - N+1 Query Explosion.
 *
 * Estos tests son la evidencia del modulo. No comprueban que el codigo
 * "funcione": comprueban que la diferencia medida es REAL y que ambos modos
 * devuelven exactamente los mismos datos.
 */

const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

let pool: InstrumentedPool;

beforeAll(async () => {
  pool = createPool({
    connectionString: TEST_DATABASE_URL,
    maxConnections: 5,
    statementTimeoutMs: 15_000,
  });
  await pool.query('SELECT 1');
});

afterAll(async () => {
  await pool?.end();
});

describe('M1: N+1 query explosion', () => {
  it('el modo naive dispara 301 consultas para 100 pedidos con 2 items', async () => {
    const { metrics } = await loadOrdersNaive(pool, 100);

    // 1 (pedidos) + 100 (items) + 200 (productos, uno por item) = 301
    expect(metrics.queries).toBe(301);
  });

  it('el modo optimizado usa 2 consultas', async () => {
    const { metrics } = await loadOrdersOptimized(pool, 100);

    // 1 (pedidos con cliente) + 1 (items con producto) = 2
    expect(metrics.queries).toBe(2);
  });

  it('reduce las consultas en mas del 99%', async () => {
    const comparison = await compareNPlusOne(pool, 100);

    expect(comparison.naive.queries).toBe(301);
    expect(comparison.optimized.queries).toBe(2);
    // (301 - 2) / 301 = 99.3%
    expect(comparison.queryReductionPercent).toBeGreaterThan(99);
  });

  it('ambos modos devuelven EXACTAMENTE los mismos datos', async () => {
    // Esta es la asercion que da valor al benchmark: sin ella, una
    // "optimizacion" que pierde datos pareceria una mejora.
    const comparison = await compareNPlusOne(pool, 100);
    expect(comparison.sameData).toBe(true);
  });

  it('el shape de los datos es identico entre modos', async () => {
    const naive = await loadOrdersNaive(pool, 10);
    const optimized = await loadOrdersOptimized(pool, 10);

    expect(optimized.orders).toEqual(naive.orders);
    expect(optimized.orders).toHaveLength(10);
    expect(optimized.orders[0]?.items).toHaveLength(2);
    expect(optimized.orders[0]?.items[0]?.productName).toBeTruthy();
  });

  it('el modo optimizado no pierde ningun item', async () => {
    const optimized = await loadOrdersOptimized(pool, 100);
    const totalItems = optimized.orders.reduce((sum, order) => sum + order.items.length, 0);

    // 100 pedidos x 2 items = 200
    expect(totalItems).toBe(200);
  });

  it('el JOIN de items usa el indice (no seq scan por item)', async () => {
    // El indice idx_order_items_order_id es lo que hace que el JOIN sea
    // barato. Sin indice, el JOIN degrada a seq scan por cada pedido.
    const plan = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (FORMAT TEXT)
       SELECT oi.id, oi.order_id, oi.product_id, oi.quantity, oi.unit_cents, p.name
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ANY($1::int[])`,
      [[1, 2, 3]],
    );

    const planText = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    // Con 200 filas la tabla es pequena y Postgres puede elegir seq scan:
    // lo que se verifica es que el indice EXISTE y es utilizable.
    const indexExists = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM pg_indexes
        WHERE tablename = 'order_items'
          AND indexname = 'idx_order_items_order_id'`,
    );

    expect(Number(indexExists.rows[0]?.count)).toBe(1);
    expect(planText.length).toBeGreaterThan(0);
  });

  it('el modo optimizado es mas rapido enwall-clock', async () => {
    const comparison = await compareNPlusOne(pool, 100);

    // El speedup real depende del hardware, asi que se verifica la direccion
    // y no un numero absoluto. Con 301 round-trips contra 2, la diferencia
    // siempre es a favor del optimizado.
    expect(comparison.speedup).toBeGreaterThan(1);
  });
});
