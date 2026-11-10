import type { QueryResult, QueryResultRow } from 'pg';
import type { InstrumentedPool } from '../../infrastructure/persistence/database.js';

/**
 * Modulo M1 - N+1 Query Explosion.
 *
 * PROBLEMA
 * --------
 * Al cargar un listado de pedidos con sus items y producto, la version ingenua
 * usa lazy loading: primero trae los pedidos, y luego por cada item lanza una
 * consulta para su producto. Con 100 pedidos y 2 items cada uno eso son
 * 1 + 100 + 200 = 301 consultas.
 *
 * El coste no es solo el tiempo: es el round-trip por consulta. Con la base de
 * datos en otra maquina, cada consulta paga latencia de red. 301 round-trips
 * matan la p95 aunque cada consulta sea rapida.
 *
 * SOLUCION
 * --------
 * Dos consultas en total: pedidos con su cliente, y todos los items con su
 * producto en una sola pasada. 301 -> 2 es una reduccion del 99.3%.
 *
 * POR QUE ESTA ESTRUCTURA
 * -----------------------
 * El repositorio se consulta con una funcion que devuelve el mismo shape de
 * datos en ambos modos. La diferencia entre naive y optimizado queda aislada
 * en la implementacion, no en el consumidor. Asi el benchmark mide la
 * diferencia real y no una diferencia artificial de API.
 *
 * CONTEO DE CONSULTAS
 * ------------------
 * El numero de queries NO se cuenta a mano en los call sites: lo intercepta
 * el driver (ver InstrumentedPool). Si se contara a mano, agregar una consulta
 * y olvidar el increment haria que el benchmark reportara menos queries de las
 * reales y el modo optimizado pareceria mejor de lo que es.
 */

export interface OrderItemView {
  itemId: number;
  orderId: number;
  productId: number;
  quantity: number;
  unitCents: number;
  productName: string;
}

export interface OrderView {
  id: number;
  reference: string;
  customerId: number;
  customerName: string;
  totalCents: number;
  status: string;
  items: OrderItemView[];
}

export interface QueryMetrics {
  queries: number;
  durationMs: number;
}

export interface OrdersWithMetrics {
  orders: OrderView[];
  metrics: QueryMetrics;
}

const ORDER_COUNT = 100;

function groupByOrderId(rows: OrderItemView[]): Map<number, OrderItemView[]> {
  const grouped = new Map<number, OrderItemView[]>();
  for (const row of rows) {
    const existing = grouped.get(row.orderId);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(row.orderId, [row]);
    }
  }
  return grouped;
}

function toOrderView(order: Omit<OrderView, 'items'>, items: OrderItemView[]): OrderView {
  return { ...order, items };
}

/**
 * MODO NAIVE - Lazy loading.
 *
 * Una consulta para los pedidos, y despues DOS consultas por item (items del
 * pedido y producto del item). Con 100 pedidos x 2 items: 301 consultas.
 */
export async function loadOrdersNaive(
  pool: InstrumentedPool,
  limit: number = ORDER_COUNT,
): Promise<OrdersWithMetrics> {
  const started = performance.now();

  // El conteo es LOCAL a esta operacion, no el del pool.
  //
  // El contador del pool es global desde su creacion. Si dos operaciones
  // corren a la vez (el doble montaje del StrictMode en desarrollo, o un
  // auto-refresh que pisa a una carga en curso), cada una ve los queries
  // de la otra y el resultado sale inflado: el dashboard llegaba a
  // mostrar 307 queries en vez de 301.
  let queries = 0;

  // Wrapper local que cuenta y delega. Es MAS SEGURO que poner un count()
  // antes de cada query: si se agrega una consulta nueva y se olvida el
  // count, el numero miente. Con el wrapper, toda query de la operacion
  // pasa por ahi y no se puede olvidar.
  const counting = {
    query: async <R extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: unknown[],
    ): Promise<QueryResult<R>> => {
      queries += 1;
      return pool.query<R>(sql, values);
    },
  };

  const { result } = await pool.withQueryCount(async () => {
    const orderRows = await counting.query<{
      id: number;
      reference: string;
      customer_id: number;
      customer_name: string;
      total_cents: number;
      status: string;
    }>(
      `SELECT o.id, o.reference, o.customer_id, c.name AS customer_name,
              o.total_cents, o.status
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
        ORDER BY o.id
        LIMIT $1`,
      [limit],
    );

    const orders: OrderView[] = [];

    for (const row of orderRows.rows) {
      // N+1 parte 1: los items de este pedido.
      const itemRows = await counting.query<{
        id: number;
        order_id: number;
        product_id: number;
        quantity: number;
        unit_cents: number;
      }>(
        `SELECT id, order_id, product_id, quantity, unit_cents
           FROM order_items
          WHERE order_id = $1`,
        [row.id],
      );

      // N+1 parte 2: el producto de cada item. Un SELECT POR ITEM, no por
      // pedido: por eso el total llega a 301 (1 + 100 items + 200 productos).
      // Este es el N+1 real, sin saneamiento.
      const items: OrderItemView[] = [];
      for (const item of itemRows.rows) {
        const productRows = await counting.query<{ id: number; name: string }>(
          'SELECT id, name FROM products WHERE id = $1',
          [item.product_id],
        );
        const product = productRows.rows[0];

        items.push({
          itemId: item.id,
          orderId: item.order_id,
          productId: item.product_id,
          quantity: item.quantity,
          unitCents: item.unit_cents,
          productName: product?.name ?? '(desconocido)',
        });
      }

      orders.push(
        toOrderView(
          {
            id: row.id,
            reference: row.reference,
            customerId: row.customer_id,
            customerName: row.customer_name,
            totalCents: row.total_cents,
            status: row.status,
          },
          items,
        ),
      );
    }

    return orders;
  });

  return {
    orders: result,
    metrics: { queries, durationMs: performance.now() - started },
  };
}

/**
 * MODO OPTIMIZADO - JOIN con seleccion explicita de columnas.
 *
 * Dos consultas en total: pedidos con su cliente, y todos los items con su
 * producto en una sola vez. El agrupado en memoria reemplaza el N+1.
 */
export async function loadOrdersOptimized(
  pool: InstrumentedPool,
  limit: number = ORDER_COUNT,
): Promise<OrdersWithMetrics> {
  const started = performance.now();

  let queries = 0;

  // Wrapper local que cuenta y delega. Es MAS SEGURO que poner un count()
  // antes de cada query: si se agrega una consulta nueva y se olvida el
  // count, el numero miente. Con el wrapper, toda query de la operacion
  // pasa por ahi y no se puede olvidar.
  const counting = {
    query: async <R extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: unknown[],
    ): Promise<QueryResult<R>> => {
      queries += 1;
      return pool.query<R>(sql, values);
    },
  };

  const { result } = await pool.withQueryCount(async () => {
    const orderRows = await counting.query<{
      id: number;
      reference: string;
      customer_id: number;
      customer_name: string;
      total_cents: number;
      status: string;
    }>(
      `SELECT o.id, o.reference, o.customer_id, c.name AS customer_name,
              o.total_cents, o.status
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
        ORDER BY o.id
        LIMIT $1`,
      [limit],
    );

    const itemRows = await counting.query<{
      id: number;
      order_id: number;
      product_id: number;
      quantity: number;
      unit_cents: number;
      product_name: string;
    }>(
      `SELECT oi.id, oi.order_id, oi.product_id, oi.quantity, oi.unit_cents,
              p.name AS product_name
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = ANY($1::int[])
        ORDER BY oi.order_id, oi.id`,
      [orderRows.rows.map((r) => r.id)],
    );

    const grouped = groupByOrderId(
      itemRows.rows.map((row) => ({
        itemId: row.id,
        orderId: row.order_id,
        productId: row.product_id,
        quantity: row.quantity,
        unitCents: row.unit_cents,
        productName: row.product_name,
      })),
    );

    return orderRows.rows.map((row) =>
      toOrderView(
        {
          id: row.id,
          reference: row.reference,
          customerId: row.customer_id,
          customerName: row.customer_name,
          totalCents: row.total_cents,
          status: row.status,
        },
        grouped.get(row.id) ?? [],
      ),
    );
  });

  return {
    orders: result,
    metrics: { queries, durationMs: performance.now() - started },
  };
}

/**
 * Ejecuta ambos modos y devuelve la comparativa. El benchmark usa esto para
 * producir el reporte que va al README y al job de regresion de la CI.
 */
export interface BenchmarkComparison {
  naive: QueryMetrics;
  optimized: QueryMetrics;
  queryReductionPercent: number;
  speedup: number;
  sameData: boolean;
}

export async function compareNPlusOne(
  pool: InstrumentedPool,
  limit = ORDER_COUNT,
): Promise<BenchmarkComparison> {
  const naive = await loadOrdersNaive(pool, limit);
  const optimized = await loadOrdersOptimized(pool, limit);

  // La comparacion solo vale si ambos modos devuelven EXACTAMENTE lo mismo.
  // Si difieren, el benchmark esta midiendo un bug, no una mejora.
  const sameData = JSON.stringify(naive.orders) === JSON.stringify(optimized.orders);

  return {
    naive: naive.metrics,
    optimized: optimized.metrics,
    queryReductionPercent:
      naive.metrics.queries === 0
        ? 0
        : ((naive.metrics.queries - optimized.metrics.queries) / naive.metrics.queries) * 100,
    speedup:
      optimized.metrics.durationMs === 0
        ? 0
        : naive.metrics.durationMs / optimized.metrics.durationMs,
    sameData,
  };
}
