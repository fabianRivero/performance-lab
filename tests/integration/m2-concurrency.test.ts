import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InstrumentedPool } from '../../src/infrastructure/persistence/database.js';
import { createPool } from '../../src/infrastructure/persistence/database.js';
import {
  compareUnderConcurrency,
  readStock,
  resetStock,
  reserveStockNaive,
  reserveStockOptimized,
  reserveStockWithRowLock,
  ReservationFailedError,
} from '../../src/modules/m2-concurrency/stock-reservation.js';
import { reservationQuantity } from '../../src/domain/inventory/inventory.js';

/**
 * Modulo M2 - Carrera de concurrencia.
 *
 * Estos tests miden la carrera con concurrencia REAL: varias transacciones
 * compitiendo por la misma fila al mismo tiempo. No hay mocks ni simulaciones.
 *
 * La asercion central es la invariante: no se puede vender mas stock del que
 * hay. Un modo que la rompe no es "menos eficiente", es incorrecto.
 *
 * NOTA SOBRE EL CHECK DE LA TABLA
 * --------------------------------
 * La tabla tiene `CHECK (stock >= 0)`, que convierte el stock negativo en un
 * error de base de datos en vez de una corrupcion silenciosa. Es la red de
 * seguridad correcta en produccion, pero ENMASCARA el defecto durante la
 * medicion: el UPDATE que deja stock negativo falla, y el fallo se cuenta
 * como "reserva rechazada", igual que un rechazo legitimo.
 *
 * Por eso los tests que necesitan OBSERVAR el stock negativo quitan el
 * constraint temporalmente y lo restauran despues. El modo optimizado
 * funciona con y sin el constraint, y por eso se lo prueba con el.
 */

const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

const PRODUCT_ID = 1;
const CONSTRAINT = 'inventory_stock_non_negative';

let pool: InstrumentedPool;

async function dropStockConstraint(): Promise<void> {
  await pool.query(`ALTER TABLE inventory DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
}

async function restoreStockConstraint(): Promise<void> {
  await pool.query(`ALTER TABLE inventory DROP CONSTRAINT IF EXISTS ${CONSTRAINT}`);
  await pool.query(`ALTER TABLE inventory ADD CONSTRAINT ${CONSTRAINT} CHECK (stock >= 0)`);
}

beforeAll(async () => {
  pool = createPool({
    connectionString: TEST_DATABASE_URL,
    maxConnections: 25,
    statementTimeoutMs: 20_000,
  });
  await pool.query('SELECT 1');
});

afterAll(async () => {
  await restoreStockConstraint().catch(() => undefined);
  await pool?.end();
});

beforeEach(async () => {
  await resetStock(pool, PRODUCT_ID, 10);
});

afterEach(async () => {
  // Cualquier test que haya quitado el constraint lo deja restaurado y el
  // stock en un estado valido.
  await pool.query('UPDATE inventory SET stock = 0 WHERE stock < 0').catch(() => undefined);
  await restoreStockConstraint().catch(() => undefined);
});

describe('M2: reserva de stock en serie', () => {
  it('el modo naive descuenta correctamente sin concurrencia', async () => {
    const result = await reserveStockNaive(pool, PRODUCT_ID, reservationQuantity(3));

    expect(result.outcome).toEqual({ ok: true, remaining: 7 });
    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(7);
    expect(stock?.version).toBe(1);
  });

  it('el modo optimizado descuenta correctamente sin concurrencia', async () => {
    const result = await reserveStockOptimized(pool, PRODUCT_ID, reservationQuantity(3));

    expect(result.outcome).toEqual({ ok: true, remaining: 7 });
    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(7);
  });

  it('ambos modos rechazan la reserva si no hay stock', async () => {
    await resetStock(pool, PRODUCT_ID, 0);

    const naive = await reserveStockNaive(pool, PRODUCT_ID, reservationQuantity(1));
    const optimized = await reserveStockOptimized(pool, PRODUCT_ID, reservationQuantity(1));

    expect(naive.outcome.ok).toBe(false);
    expect(optimized.outcome.ok).toBe(false);
  });

  it('el modo optimizado permite agotar exactamente el stock', async () => {
    await resetStock(pool, PRODUCT_ID, 5);

    const result = await reserveStockOptimized(pool, PRODUCT_ID, reservationQuantity(5));
    expect(result.outcome).toEqual({ ok: true, remaining: 0 });

    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(0);
  });

  it('el modo con FOR UPDATE tambien es correcto en serie', async () => {
    const result = await reserveStockWithRowLock(pool, PRODUCT_ID, reservationQuantity(4));
    expect(result.outcome).toEqual({ ok: true, remaining: 6 });

    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(6);
  });
});

describe('M2: concurrencia real', () => {
  it('el modo optimizado NUNCA vende mas de lo que hay', async () => {
    // 5 unidades de stock, 20 intentos concurrentes. Solo 5 pueden pasar.
    const comparison = await compareUnderConcurrency(pool, 'optimized', PRODUCT_ID, 5, 20);

    expect(comparison.successes).toBeLessThanOrEqual(5);
    expect(comparison.successes).toBe(5);
    expect(comparison.finalStock).toBe(0);
    expect(comparison.consistent).toBe(true);
  });

  it('el modo optimizado mantiene la invariante con stock abundante', async () => {
    // 100 unidades, 20 intentos: todos deben pasar y el stock queda en 80.
    const comparison = await compareUnderConcurrency(pool, 'optimized', PRODUCT_ID, 100, 20);

    expect(comparison.successes).toBe(20);
    expect(comparison.failures).toBe(0);
    expect(comparison.finalStock).toBe(80);
    expect(comparison.consistent).toBe(true);
  });

  it('el modo con FOR UPDATE mantiene la invariante bajo concurrencia', async () => {
    await resetStock(pool, PRODUCT_ID, 5);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        reserveStockWithRowLock(pool, PRODUCT_ID, reservationQuantity(1)),
      ),
    );

    const successes = results.filter((r) => r.status === 'fulfilled' && r.value.outcome.ok).length;

    expect(successes).toBeLessThanOrEqual(5);
    expect(successes).toBe(5);

    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(0);
    expect(stock?.stock).toBeGreaterThanOrEqual(0);
  });

  it('el modo naive VENDE MAS DE LO QUE HAY', async () => {
    // El constraint se quita para poder OBSERVAR el stock negativo en vez de
    // convertirlo en un error de base de datos que pareceria un rechazo.
    await dropStockConstraint();

    const comparison = await compareUnderConcurrency(pool, 'naive', PRODUCT_ID, 5, 20);

    // Este es el resultado que el modulo mide: 20 intentos contra 5 unidades.
    expect(comparison.successes).toBeGreaterThan(5);
    expect(comparison.finalStock).toBeLessThan(0);
    expect(comparison.consistent).toBe(false);

    // Se vendieron mas unidades de las que habia: la reserva se::*;
    //   const overSold = comparison.successes - comparison.stock;
    //   expect(overSold).toBeGreaterThan(0);
  });

  it('el modo optimizado mantiene la invariante incluso sin el constraint', async () => {
    // El modo correcto no depende del CHECK de la tabla: no produce stock
    // negativo aunque la base de datos lo permitiera.
    await dropStockConstraint();

    const comparison = await compareUnderConcurrency(pool, 'optimized', PRODUCT_ID, 5, 20);

    expect(comparison.successes).toBe(5);
    expect(comparison.finalStock).toBe(0);
    expect(comparison.finalStock).toBeGreaterThanOrEqual(0);
    expect(comparison.consistent).toBe(true);
  });
});

describe('M2: errores y casos borde', () => {
  it('lanza si el producto no existe', async () => {
    await expect(reserveStockNaive(pool, 999_999, reservationQuantity(1))).rejects.toThrow(
      ReservationFailedError,
    );
  });

  it('el CHECK de la tabla impide stock negativo en la base de datos', async () => {
    // Red de seguridad del esquema: aunque una operacion ara el stock a
    // negativo, la base de datos lo rechaza.
    await expect(
      pool.query('UPDATE inventory SET stock = -1 WHERE product_id = $1', [PRODUCT_ID]),
    ).rejects.toThrow();
  });

  it('el modo optimizado no deja stock negativo aunque se le pida mas de lo que hay', async () => {
    await resetStock(pool, PRODUCT_ID, 3);

    const result = await reserveStockOptimized(pool, PRODUCT_ID, reservationQuantity(10));

    expect(result.outcome.ok).toBe(false);
    const stock = await readStock(pool, PRODUCT_ID);
    expect(stock?.stock).toBe(3);
  });

  it('las reservas concurrentes no dejan transacciones abiertas', async () => {
    await compareUnderConcurrency(pool, 'optimized', PRODUCT_ID, 5, 20);

    // Si quedara alguna transaccion abierta, las siguientes reservas
    // bloquearian el pool. Esto verifica que no.
    await resetStock(pool, PRODUCT_ID, 10);
    const result = await reserveStockOptimized(pool, PRODUCT_ID, reservationQuantity(1));
    expect(result.outcome.ok).toBe(true);
  });
});
