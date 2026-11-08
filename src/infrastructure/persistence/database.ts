import { Pool } from 'pg';

/**
 * Pool instrumentado: cuenta las consultas en el driver, no a mano.
 *
 * POR QUE NO SE CUENTA A MANO
 * --------------------------
 * La version anterior incrementaba un contador en cada call site. Eso tiene
 * un fallo silencioso: si alguien agrega una consulta y olvida el
 * increment(), el benchmark reporta MENOS queries de las que se ejecutaron
 * y el modo "optimizado" parece mejor de lo que es. Un benchmark que miente
 * a favor es peor que no tener benchmark.
 *
 * Interceptando el driver, el conteo no puede olvidarse: toda consulta que
 * sale a la base de datos pasa por aqui.
 *
 * COMO SE IMPLEMENTA
 * ------------------
 * No se sobreescribe el metodo `query` de la clase: `pg` declara tres
 * sobrecargas (Submittable, array y QueryResultRow) y replicarlas en una
 * subclase obliga a castear los tipos, lo que debilita el tipado de toda la
 * cadena.
 *
 * En su lugar se envuelve el metodo del PROTOTIPO con una funcion que
 * conserva la firma original intacta. El contador vive en un WeakMap por
 * pool, asi que dos pools no se contaminan y no hace falta que el pool sea
 * una subclase.
 */

export interface DatabaseConfig {
  connectionString: string;
  maxConnections: number;
  statementTimeoutMs: number;
}

export function databaseConfigFromEnv(): DatabaseConfig {
  const url = process.env['DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

  return {
    connectionString: url,
    maxConnections: Number(process.env['DB_POOL_MAX'] ?? 10),
    // Un statement que se cuelga debe fallar, no dejar el pool bloqueado.
    statementTimeoutMs: Number(process.env['DB_STATEMENT_TIMEOUT_MS'] ?? 10_000),
  };
}

/** Contadores por pool. WeakMap: cuando el pool se garbage-collectea, se va el contador. */
const counters = new WeakMap<Pool, number>();

/** Firma original de `Pool.query`, capturada antes de instrumentarla. */
type OriginalQuery = Pool['query'];
let originalQuery: OriginalQuery | null = null;

/**
 * Envuelve `Pool.prototype.query` una sola vez para contar las consultas.
 *
 * Es idempotente: llamarla varias veces no vuelve a envolver el metodo.
 */
function ensureQueryInstrumented(): void {
  if (originalQuery) {
    return;
  }

  const prototype = Pool.prototype as unknown as { query: OriginalQuery };
  originalQuery = prototype.query;

  const counted = function (this: Pool, ...args: unknown[]): unknown {
    counters.set(this, (counters.get(this) ?? 0) + 1);
    // Se reenvia con los mismos argumentos y el mismo this.
    return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
  };

  prototype.query = counted as OriginalQuery;
}

export interface InstrumentedPool extends Pool {
  /** Numero de consultas ejecutadas desde la creacion del pool. */
  queryCount(): number;
  /** Devuelve el numero de consultas ejecutadas dentro del callback. */
  withQueryCount<T>(operation: () => Promise<T>): Promise<{ result: T; queries: number }>;
}

/**
 * Anade los metodos de conteo a un Pool.
 *
 * Se usa `Object.assign` sobre la instancia en lugar de una subclase: la
 * clase de `pg` queda intacta (y su tipado original intacto), y solo se
 * agregan metodos que no colisionan con los suyos.
 */
function instrument(pool: Pool): InstrumentedPool {
  ensureQueryInstrumented();

  const instrumented = pool as InstrumentedPool;

  instrumented.queryCount = function queryCount(): number {
    return counters.get(pool) ?? 0;
  };

  instrumented.withQueryCount = async function withQueryCount<T>(
    operation: () => Promise<T>,
  ): Promise<{ result: T; queries: number }> {
    const before = counters.get(pool) ?? 0;
    const result = await operation();
    return { result, queries: (counters.get(pool) ?? 0) - before };
  };

  return instrumented;
}

export function createPool(config = databaseConfigFromEnv()): InstrumentedPool {
  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.maxConnections,
    statement_timeout: config.statementTimeoutMs,
    // Evita conexiones zombis: si una conexion se rompe, el pool la descarta.
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  return instrument(pool);
}

/**
 * Ejecuta SQL y devuelve el conteo de consultas de esa operacion.
 *
 * Se usa en el seed y en las migraciones, donde interesa saber quantas
 * consultas costo cada paso.
 */
export async function countQueries(
  pool: InstrumentedPool,
  sql: string,
  values?: unknown[],
): Promise<number> {
  const { queries } = await pool.withQueryCount(() => pool.query(sql, values));
  return queries;
}
