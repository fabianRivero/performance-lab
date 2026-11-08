import type { InstrumentedPool } from '../../infrastructure/persistence/database.js';
import {
  evaluateReservation,
  reservationQuantity,
  type ReservationOutcome,
  type ReservationQuantity,
  type ProductId,
} from '../../domain/inventory/inventory.js';

/**
 * Modulo M2 - Carrera de concurrencia (double booking).
 *
 * PROBLEMA
 * --------
 * Dos clientes intentan reservar la ultima unidad de un producto al mismo
 * tiempo. El codigo ingenuo hace:
 *
 *   1. SELECT stock FROM inventory WHERE product_id = $1
 *   2. if (stock > 0) { ... }
 *   3. UPDATE inventory SET stock = stock - 1 WHERE product_id = $1
 *
 * Entre el paso 1 y el 3, otra transaccion puede leer el mismo stock y pasar
 * el paso 2. Las dos reservan y se vende mas de lo que hay.
 *
 * Es la carrera clasica de check-then-act, y es el que escribe la mayoria de
 * los sistemas en su primer mes de vida.
 *
 * HALLAZGO NOVEDOSO: DONDE EXACTAMENTE SE ROMPE
 * -------------------------------------------------
 * La ventana de carrera NO aparece si el SELECT y el UPDATE estan en la misma
 * transaccion, aunque no haya ningun lock explicito. Razon: el UPDATE toma un
 * lock de fila, las demas transacciones ESPERAN en la cola de locks, y cuando
 * mueren acquires el lock, el motor RE-EVALUA el UPDATE sobre el stock
 * ACTUAL. Por eso "stock = stock - 1" nunca se sobreescribe: es atomico.
 *
 * El problema del modo ingenuo no es el UPDATE. Es que la DECISION
 * ("si stock > 0") se tomo con un valor viejo.
 *
 * La carrera se abre de verdad cuando el SELECT y el UPDATE son STATEMENTS
 * SEPARADOS, cada uno en su propia transaccion implicita: ahi no hay lock que
 * serialice, y N clientes leen el mismo stock y N clientes escriben.
 *
 * Esa es la forma en que se escribe el codigo de verdad (un SELECT, un if, un
 * UPDATE, sin BEGIN explicito porque "para que hay que abrir transaccion si
 * es una sola operacion"), y por eso es la que mide este modulo.
 *
 * SOLUCION
 * --------
 * El mecanismo de persistencia resuelve el problema, no el codigo de negocio.
 * El dominio (evaluateReservation) es el MISMO en todos los modos: decide si
 * la reserva es valida. Lo que cambia es como se serializa el acceso:
 *
 *   - Modo naive:      SELECT y UPDATE sueltos. La decision usa stock viejo.
 *   - Modo optimized:  UPDATE condicional atomico (WHERE stock >= n), que
 *                      evalua la condicion en la propia operacion de escritura.
 *                      No hay lectura, entonces no hay decision vieja.
 *
 * AMBOS MODOS PRODUCEN EXACTAMENTE EL MISMO RESULTADO LOGICO. Eso es lo que
 * hace que el benchmark sea una comparacion valida: no se compara
 * "optimizado" contra "incorrecto", sino dos mecanismos que resuelven el
 * mismo problema, y solo uno lo resuelve bien bajo concurrencia.
 *
 * POR QUE NO `SELECT ... FOR UPDATE`
 * ---------------------------------
 * `FOR UPDATE` es la solucion clasica y funciona. Pero bloquea la fila, y con
 * ella a todos los que compiten por ella, aunque solo uno vaya a escribir. El
 * UPDATE condicional no bloquea a los lectores: serializa solo a los que
 * efectivamente escriben. Para un hot product escala mejor. Se implementan
 * las dos variantes y se mide la diferencia.
 */

/** Resultado de una reserva. */
export interface ReservationResult {
  outcome: ReservationOutcome;
  /** Version del inventario tras la operacion. */
  version: number;
  /** Consultas SQL ejecutadas. */
  queries: number;
}

/** Error cuando una reserva no se puede satisfacer. */
export class ReservationFailedError extends Error {
  readonly productId: ProductId;
  readonly requested: number;
  readonly available: number;

  constructor(productId: ProductId, requested: number, available: number) {
    super(
      `Reserva rechazada para el producto ${productId}: se pidieron ${requested} y hay ${available}`,
    );
    this.name = 'ReservationFailedError';
    this.productId = productId;
    this.requested = requested;
    this.available = available;
  }
}

/**
 * MODO NAIVE - check-then-act sin transaccion.
 *
 * Cada statement es su propia transaccion implicita. Entre el SELECT y el
 * UPDATE no hay nada que serialize las transacciones.
 *
 * ESTE ES EL MODO QUE VENDE MAS DE LO QUE HAY. No es un bug del benchmark:
 * es el bug que el benchmark mide.
 */
export async function reserveStockNaive(
  pool: InstrumentedPool,
  productId: ProductId,
  requested: ReservationQuantity,
): Promise<ReservationResult> {
  const client = await pool.connect();

  try {
    const before = pool.queryCount();

    // Paso 1: leer el stock. Sin transaccion que lo proteja, otra
    // transaccion puede leer exactamente lo mismo.
    const stockRows = await client.query<{ stock: number; version: number }>(
      'SELECT stock, version FROM inventory WHERE product_id = $1',
      [productId],
    );

    const current = stockRows.rows[0];
    if (!current) {
      throw new ReservationFailedError(productId, requested, 0);
    }

    // Paso 2: decidir. El dominio es el mismo que usa el modo optimizado.
    const outcome = evaluateReservation(current.stock, requested);

    if (!outcome.ok) {
      return { outcome, version: current.version, queries: pool.queryCount() - before };
    }

    // Paso 3: descontar. El UPDATE es atomico, pero la decision ya se tomo
    // con el stock viejo: si otra transaccion desconto entre medio, este
    // UPDATE resta de mas.
    const updateRows = await client.query<{ stock: number; version: number }>(
      'UPDATE inventory SET stock = stock - $1, version = version + 1, updated_at = now() WHERE product_id = $2 RETURNING stock, version',
      [requested, productId],
    );

    const updated = updateRows.rows[0];

    return {
      outcome: { ok: true, remaining: updated?.stock ?? outcome.remaining },
      version: updated?.version ?? current.version + 1,
      queries: pool.queryCount() - before,
    };
  } finally {
    client.release();
  }
}

/**
 * MODO OPTIMIZADO - UPDATE condicional atomico.
 *
 * Una sola operacion de escritura que incluye la condicion:
 *
 *   UPDATE inventory
 *      SET stock = stock - $1, version = version + 1
 *    WHERE product_id = $2 AND stock >= $1
 *
 * El motor evalua `stock >= $1` en el momento de la escritura, con el lock
 * de fila ya tomado. Si no se cumple, la fila no se actualiza y no hay
 * RETURNING: la reserva se rechaza. No hay ventana entre la lectura y la
 * escritura porque no hay lectura.
 *
 * Ventaja sobre `FOR UPDATE`: no bloquea la fila para los lectores que solo
 * consultan, y serializa solo a los que efectivamente escriben.
 */
export async function reserveStockOptimized(
  pool: InstrumentedPool,
  productId: ProductId,
  requested: ReservationQuantity,
): Promise<ReservationResult> {
  const client = await pool.connect();

  try {
    const before = pool.queryCount();

    // Un unico UPDATE con la condicion embebida. La fila se bloquea y se
    // evalua la condicion en la misma operacion: no hay ventana de carrera.
    const updateRows = await client.query<{ stock: number; version: number }>(
      `UPDATE inventory
          SET stock = stock - $1, version = version + 1, updated_at = now()
        WHERE product_id = $2 AND stock >= $1
        RETURNING stock, version`,
      [requested, productId],
    );

    const row = updateRows.rows[0];

    if (!row) {
      // La condicion no se cumplio: no hay stock suficiente. Se lee el stock
      // actual para poder informar cuanto habia.
      const stockRows = await client.query<{ stock: number }>(
        'SELECT stock FROM inventory WHERE product_id = $1',
        [productId],
      );
      const available = stockRows.rows[0]?.stock ?? 0;

      // Se usa el mismo dominio para decidir, para que ambos modos
      // produzcan exactamente el mismo resultado.
      return {
        outcome: evaluateReservation(available, requested),
        version: 0,
        queries: pool.queryCount() - before,
      };
    }

    return {
      outcome: { ok: true, remaining: row.stock },
      version: row.version,
      queries: pool.queryCount() - before,
    };
  } finally {
    client.release();
  }
}

/**
 * MODO OPTIMIZADO (variante) - SELECT FOR UPDATE dentro de transaccion.
 *
 * La solucion clasica: se bloquea la fila explicitamente y se lee el estado
 * consistente. Es correcta pero mas restrictiva que el UPDATE condicional:
 * bloquea la fila para todos, no solo para los que escriben.
 *
 * Se implementa para poder COMPARAR los dos mecanismos optimizados y ver
 * cuando conviene cada uno.
 */
export async function reserveStockWithRowLock(
  pool: InstrumentedPool,
  productId: ProductId,
  requested: ReservationQuantity,
): Promise<ReservationResult> {
  const client = await pool.connect();

  try {
    const before = pool.queryCount();

    await client.query('BEGIN');

    // FOR UPDATE: bloquea la fila hasta el COMMIT o ROLLBACK.
    const stockRows = await client.query<{ stock: number; version: number }>(
      'SELECT stock, version FROM inventory WHERE product_id = $1 FOR UPDATE',
      [productId],
    );

    const current = stockRows.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      throw new ReservationFailedError(productId, requested, 0);
    }

    const outcome = evaluateReservation(current.stock, requested);

    if (!outcome.ok) {
      await client.query('ROLLBACK');
      return { outcome, version: current.version, queries: pool.queryCount() - before };
    }

    await client.query(
      'UPDATE inventory SET stock = stock - $1, version = version + 1, updated_at = now() WHERE product_id = $2',
      [requested, productId],
    );
    await client.query('COMMIT');

    return {
      outcome: { ok: true, remaining: outcome.remaining },
      version: current.version + 1,
      queries: pool.queryCount() - before,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Prepara el stock de un producto para una prueba.
 */
export async function resetStock(
  pool: InstrumentedPool,
  productId: ProductId,
  stock: number,
): Promise<void> {
  await pool.query(
    'UPDATE inventory SET stock = $1, version = 0, updated_at = now() WHERE product_id = $2',
    [stock, productId],
  );
}

/**
 * Lee el estado actual del inventario. Para aserciones de los tests.
 */
export async function readStock(
  pool: InstrumentedPool,
  productId: ProductId,
): Promise<{ stock: number; version: number } | undefined> {
  const rows = await pool.query<{ stock: number; version: number }>(
    'SELECT stock, version FROM inventory WHERE product_id = $1',
    [productId],
  );
  return rows.rows[0];
}

/** Modos de reserva comparables. */
export type ReservationMode = 'naive' | 'optimized' | 'row-lock';

const RESERVERS: Record<ReservationMode, typeof reserveStockOptimized> = {
  naive: reserveStockNaive,
  optimized: reserveStockOptimized,
  'row-lock': reserveStockWithRowLock,
};

/**
 * Compara un modo de reserva bajo concurrencia real.
 *
 * Lanza N reservas concurrentes sobre un stock dado y devuelve cuantas
 * tuvieron exito. En el modo correcto, el numero de exitos nunca excede el
 * stock disponible.
 */
export interface ConcurrencyComparison {
  mode: ReservationMode;
  stock: number;
  attempts: number;
  successes: number;
  failures: number;
  finalStock: number;
  /** true si nunca se vendio mas de lo que habia. */
  consistent: boolean;
  durationMs: number;
}

export async function compareUnderConcurrency(
  pool: InstrumentedPool,
  mode: ReservationMode,
  productId: ProductId,
  stock: number,
  attempts: number,
): Promise<ConcurrencyComparison> {
  await resetStock(pool, productId, stock);

  const started = performance.now();
  let successes = 0;
  let failures = 0;

  const reserve = RESERVERS[mode];

  // Cada reserva toma su propia conexion del pool. Las transacciones se
  // solapan porque el BEGIN implicito de cada SELECT no espera a los demas.
  const results = await Promise.allSettled(
    Array.from({ length: attempts }, async () => {
      const result = await reserve(pool, productId, reservationQuantity(1));
      return result;
    }),
  );

  for (const r of results) {
    if (r.status === 'fulfilled' && r.value.outcome.ok) {
      successes += 1;
    } else {
      failures += 1;
    }
  }

  const final = await readStock(pool, productId);
  const finalStock = final?.stock ?? 0;

  return {
    mode,
    stock,
    attempts,
    successes,
    failures,
    finalStock,
    // La invariante: no se vendio mas de lo que habia y el stock no quedo
    // negativo.
    consistent: finalStock >= 0 && successes <= stock,
    durationMs: performance.now() - started,
  };
}
