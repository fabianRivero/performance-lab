import type { InstrumentedPool } from '../../infrastructure/persistence/database.js';

/**
 * Modulo M5 - Paginacion por offset vs. paginacion por cursor.
 *
 * PROBLEMA
 * --------
 * `SELECT ... ORDER BY id LIMIT 50 OFFSET 450000` parece inofensivo: es un
 * ORDER BY con un salto. Pero la base de datos tiene que RECORRER las 450.000
 * filas para saber cuales descartar, y despues devolver 50.
 *
 * El coste crece con la pagina, no con el tamano de la pagina. La pagina 1 es
 * instantanea; la pagina 9.000 tarda cada vez mas. Con Offset el coste de
 * la pagina N es proporcional a N.
 *
 * Hay un segundo problema, mas sutil y mas caro: con OFFSET, si otra
 * transaccion inserta o borra filas entre la pagina 1 y la pagina 2, las
 * filas se DESPLAZAN y el cliente ve registros repetidos o se salta
 * algunos. La paginacion con offset es inherentemente inconsistente bajo
 * escritura concurrente.
 *
 * SOLUCION
 * --------
 * El cursor recuerda DONDE ESTABAMOS, no CUANTOS NOS SALTAMOS. La consulta
 * dice "lo que viene despues de este id", y el indice hace el resto:
 *
 *   SELECT ... WHERE id > $cursor ORDER BY id LIMIT 50
 *
 * Con el indice en id, la base de datos empieza en la posicion del cursor y
 * lee 50 filas. El coste es O(limit) siempre, en cualquier pagina.
 *
 * Ademas el cursor es ESTABLE: si otra transaccion inserta filas, la pagina
 * siguiente no se desplaza, porque la condicion "id > cursor" sigue
 * execuntandose sobre el mismo valor.
 *
 * LIMITACION DEL CURSOR: no permite saltar a la pagina 500 sin recorrer las
 * 499 anteriores. Eso es correcto: un cursor es para recorrer hacia adelante,
 * no para paginar al azar. Y para el caso de uso real (scroll infinito,
 * "cargar mas"), es exactamente lo que se necesita.
 *
 * NOTA SOBRE LOS DATOS
 * -------------------
 * Este modulo usa su propia tabla (`pagination_orders`) y no la de los
 * pedidos. Cada modulo necesita su propio volumen: el seed original tiene
 * 100 pedidos con 2 items cada uno, que es el volumen exacto con el que M1
 * mide 201 vs 2 queries. Si M5 trunca esa tabla, M1 deja de poder medir.
 * Aislar los datos de cada modulo hace que ambos puedan correr en la misma
 * suite sin depender del orden.
 */

/** Una pagina de resultados. */
export interface Page<T> {
  items: T[];
  /** Cursor para pedir la pagina siguiente. null si no hay mas. */
  nextCursor: string | null;
  /** Cantidad de items en esta pagina. */
  count: number;
  /** Consultas SQL ejecutadas. */
  queries: number;
  /** Duracion total, en milisegundos. */
  durationMs: number;
}

/** Metrica de una consulta de paginacion. */
export interface PaginationMetrics {
  queries: number;
  durationMs: number;
  /** Filas devueltas. */
  rowsReturned: number;
}

/** Fila de pedido tal como la devuelve la paginacion. */
export interface OrderRow {
  id: number;
  reference: string;
  customer_id: number;
  total_cents: number;
  status: string;
}

/**
 * MODO OFFSET - la forma ingenua.
 *
 * La base de datos recorre y descarta las filas del offset. En una tabla
 * grande, la pagina 1000 cuesta lo que recorrer 1000 paginas.
 */
export async function fetchPageWithOffset(
  pool: InstrumentedPool,
  options: { limit?: number; offset?: number } = {},
): Promise<Page<OrderRow>> {
  const limit = options.limit ?? 50;
  const offset = options.offset ?? 0;
  const started = performance.now();

  const { result, queries } = await pool.withQueryCount(async () => {
    const rows = await pool.query<OrderRow>(
      `SELECT id, reference, customer_id, total_cents, status
         FROM pagination_orders
        ORDER BY id
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return rows;
  });

  const durationMs = performance.now() - started;

  const items = result.rows;
  const hasMore = items.length === limit;

  return {
    items,
    nextCursor: hasMore ? String(offset + limit) : null,
    count: items.length,
    queries,
    durationMs,
  };
}

/**
 * MODO CURSOR - la solucion.
 *
 * La condicion "id > cursor" con el indice en id permite a la base de datos
 * arrancar directamente en la posicion del cursor.
 */
export async function fetchPageWithCursor(
  pool: InstrumentedPool,
  options: { limit?: number; cursor?: string | null } = {},
): Promise<Page<OrderRow>> {
  const limit = options.limit ?? 50;
  const started = performance.now();

  const cursorId = parseCursor(options.cursor ?? null);

  const { result, queries } = await pool.withQueryCount(async () => {
    if (cursorId === null) {
      // Primera pagina: sin condicion.
      const rows = await pool.query<OrderRow>(
        `SELECT id, reference, customer_id, total_cents, status
           FROM pagination_orders
          ORDER BY id
          LIMIT $1`,
        [limit],
      );
      return rows;
    }

    const rows = await pool.query<OrderRow>(
      `SELECT id, reference, customer_id, total_cents, status
         FROM pagination_orders
        WHERE id > $1
        ORDER BY id
        LIMIT $2`,
      [cursorId, limit],
    );
    return rows;
  });

  const durationMs = performance.now() - started;
  const items = result.rows;
  const hasMore = items.length === limit;

  return {
    items,
    // El cursor es el ultimo id devuelto, no un offset. Es estable ante
    // inserciones concurrentes.
    nextCursor: hasMore && items.length > 0 ? String(items[items.length - 1]?.id) : null,
    count: items.length,
    queries,
    durationMs,
  };
}

/**
 * Parsea un cursor, validandolo.
 *
 * Un cursor corrupto (editado a mano, truncado por un proxy, con caracteres
 * raros) NO debe producir una consulta silenciosamente incorrecta. O es un
 * id valido, o es un error explicito.
 */
export function parseCursor(cursor: string | null): number | null {
  if (cursor === null || cursor === '') {
    return null;
  }

  const parsed = Number(cursor);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new InvalidCursorError(cursor);
  }

  return parsed;
}

/** Error de cursor invalido. */
export class InvalidCursorError extends Error {
  readonly received: string;

  constructor(received: string) {
    super(
      `Cursor invalido: ${JSON.stringify(received)}. ` +
        'Un cursor debe ser el id de la ultima fila de la pagina anterior.',
    );
    this.name = 'InvalidCursorError';
    this.received = received;
  }
}

/**
 * Comparacion del coste real de ambas estrategias.
 *
 * El dato clave no es la latencia: es el numero de filas que la base de
 * datos tiene que RECORRER. Con offset, la pagina N recorre N paginas. Con
 * cursor, siempre recorre una.
 *
 * El ratio entre ambos es (n+1)/2 con n paginas: con offset se recorre 3
 * veces mas filas en la pagina 5, y 50 veces mas en la pagina 100. Ese
 * crecimiento lineal es lo que hace que la paginacion profunda con offset
 * no escale.
 */
export interface PaginationComparison {
  /** Paginas que seRQ compararon. */
  pages: number;
  limit: number;
  /** Filas recorridas por el modo offset. */
  offsetRowsScanned: number;
  /** Filas recorridas por el modo cursor. */
  cursorRowsScanned: number;
  /** Ratio de filas recorridas: offset/cursor. */
  scanRatio: number;
  offsetDurationMs: number;
  cursorDurationMs: number;
}

/**
 * Compara el coste de recorrer N paginas con ambas estrategias.
 */
export async function comparePagination(
  pool: InstrumentedPool,
  options: { pages?: number; limit?: number } = {},
): Promise<PaginationComparison> {
  const pages = options.pages ?? 10;
  const limit = options.limit ?? 50;

  // Modo offset: recorre TODAS las filas anteriores en cada pagina.
  //
  // El numero de filas que el motor ESCANEA es (offset + limit), no las
  // filas que devuelve: con LIMIT 50 OFFSET 90, el motor recorre 140 filas
  // para devolver 50. Y si la tabla se queda sin filas, escanea las que
  // hay, no las que limit dice.
  const offsetStarted = performance.now();
  let offsetRowsScanned = 0;
  for (let page = 0; page < pages; page += 1) {
    const offset = page * limit;
    const result = await pool.query<OrderRow>(
      `SELECT id, reference, customer_id, total_cents, status
         FROM pagination_orders
        ORDER BY id
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    // min(limit, filas disponibles a partir del offset) + offset descartadas.
    const available = Math.max(0, result.rows.length);
    offsetRowsScanned += offset + available;
  }
  const offsetDurationMs = performance.now() - offsetStarted;

  // Modo cursor: cada pagina recorre exactamente limit filas.
  const cursorStarted = performance.now();
  let cursorRowsScanned = 0;
  let cursor: string | null = null;
  for (let page = 0; page < pages; page += 1) {
    const result = await fetchPageWithCursor(pool, { limit, cursor });
    cursorRowsScanned += result.items.length;
    cursor = result.nextCursor;
  }
  const cursorDurationMs = performance.now() - cursorStarted;

  return {
    pages,
    limit,
    offsetRowsScanned,
    cursorRowsScanned,
    scanRatio: cursorRowsScanned === 0 ? 0 : offsetRowsScanned / cursorRowsScanned,
    offsetDurationMs,
    cursorDurationMs,
  };
}
