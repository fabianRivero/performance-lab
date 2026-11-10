import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createPool, type InstrumentedPool } from './infrastructure/persistence/database.js';

/**
 * Servidor HTTP del Performance Lab.
 *
 * Tres responsabilidades, deliberadamente pocas:
 *   1. `/health`  - liveness y readiness. Dice si la app y sus dependencias
 *                   responden. Lo consume el HEALTHCHECK del Dockerfile.
 *   2. `/metrics` - exposicion de metricas en formato Prometheus. Lo consume
 *                   cualquier scraper y es lo que un hiring manager ve cuando
 *                   pregunta "como se que esto esta monitoreado".
 *   3. `/api/v1/orders` - exposicion del modulo M1, con el parametro `mode`
 *                   para elegir entre naive y optimizado. Es la superficie que
 *                   consume el dashboard comparativo.
 */

const PORT = Number(process.env['PORT'] ?? 3000);

let pool: InstrumentedPool;

interface HealthStatus {
  status: 'ok' | 'degraded';
  uptimeSeconds: number;
  checks: {
    database: { ok: boolean; latencyMs: number | null };
    redis: { ok: boolean; latencyMs: number | null };
  };
}

const startedAt = Date.now();

async function checkDatabase(): Promise<{ ok: boolean; latencyMs: number | null }> {
  const t0 = performance.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Number((performance.now() - t0).toFixed(2)) };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

async function checkRedis(): Promise<{ ok: boolean; latencyMs: number | null }> {
  const t0 = performance.now();
  try {
    const url = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
    // Se usa una conexion efimera: el check de health no debe mantener una
    // conexion permanente abierta.
    const { default: Redis } = await import('ioredis');
    const client = new Redis(url, { connectTimeout: 2_000, maxRetriesPerRequest: 1 });
    try {
      await client.ping();
      return { ok: true, latencyMs: Number((performance.now() - t0).toFixed(2)) };
    } finally {
      await client.quit().catch(() => undefined);
    }
  } catch {
    return { ok: false, latencyMs: null };
  }
}

async function healthStatus(): Promise<HealthStatus> {
  const [database, redis] = await Promise.all([checkDatabase(), checkRedis()]);
  return {
    status: database.ok && redis.ok ? 'ok' : 'degraded',
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    checks: { database, redis },
  };
}

/**
 * Metricas en formato Prometheus.
 *
 * La regla de los cuatro recursos del plan: las unicas que un panel de
 * observabilidad tiene que exponer son latencia, trafico, errores y
 * saturacion. Los endpoints exponen contadores de lo que el servidor sabe.
 */
function metricsPayload(requestCount: number, errorCount: number): string {
  const uptime = Math.floor((Date.now() - startedAt) / 1000);
  const lines = [
    '# HELP perf_lab_uptime_seconds Seconds since the process started.',
    '# TYPE perf_lab_uptime_seconds gauge',
    `perf_lab_uptime_seconds ${uptime}`,
    '',
    '# HELP perf_lab_http_requests_total Total HTTP requests handled.',
    '# TYPE perf_lab_http_requests_total counter',
    `perf_lab_http_requests_total ${requestCount}`,
    '',
    '# HELP perf_lab_http_errors_total Total HTTP requests that returned 5xx.',
    '# TYPE perf_lab_http_errors_total counter',
    `perf_lab_http_errors_total ${errorCount}`,
    '',
    '# HELP perf_lab_pool_connections_total Configured maximum of DB pool connections.',
    '# TYPE perf_lab_pool_connections_total gauge',
    `perf_lab_pool_connections_total ${pool?.options?.max ?? 0}`,
    '',
  ];
  return lines.join('\n');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname === '/health') {
    const status = await healthStatus();
    sendJson(res, status.status === 'ok' ? 200 : 503, status);
    return;
  }

  if (url.pathname === '/metrics') {
    const payload = metricsPayload(requestCount, errorCount);
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(payload);
    return;
  }

  if (url.pathname === '/api/v1/orders') {
    const mode = url.searchParams.get('mode') ?? 'optimized';
    const limit = Number(url.searchParams.get('limit') ?? 100);
    const { loadOrdersNaive, loadOrdersOptimized } =
      await import('./modules/m1-n-plus-one/orders-loader.js');

    const result =
      mode === 'naive'
        ? await loadOrdersNaive(pool, limit)
        : await loadOrdersOptimized(pool, limit);

    sendJson(res, 200, { mode, metrics: result.metrics, orders: result.orders });
    return;
  }

  if (url.pathname === '/api/v1/benchmarks') {
    // Todos los modulos del benchmark, para que el dashboard pueda mostrar
    // la comparativa completa en una sola vista.
    const { compareNPlusOne } = await import('./modules/m1-n-plus-one/orders-loader.js');
    const { compareUnderConcurrency } =
      await import('./modules/m2-concurrency/stock-reservation.js');

    const limit = Number(url.searchParams.get('limit') ?? 100);

    // El conteo de queries es POR OPERACION, no acumulado.
    //
    // El pool lleva un contador global desde su creacion, asi que si se
    // midieran varios modulos en secuencia sin snapshots, el segundo
    // reportedaria el total acumulado: el dashboard llegaba a mostrar 341
    // queries en vez de 301.
    const queriesBefore = pool.queryCount();
    const m1 = await compareNPlusOne(pool, limit);
    const m1Queries = pool.queryCount() - queriesBefore;

    // La concurrencia se mide con el stock disponible en este momento.
    const stock = 5;
    await pool.query('UPDATE inventory SET stock = $1, version = 0 WHERE product_id = 1', [stock]);
    const m2Naive = await compareUnderConcurrency(pool, 'naive', 1, stock, limit);
    const m2Optimized = await compareUnderConcurrency(pool, 'optimized', 1, stock, limit);
    await pool.query('UPDATE inventory SET stock = 100, version = 0 WHERE product_id = 1');

    sendJson(res, 200, {
      generatedAt: new Date().toISOString(),
      modules: [
        {
          id: 'm1-n-plus-one',
          title: 'N+1 Query Explosion',
          kind: 'queries',
          naive: { metric: m1.naive.queries, durationMs: m1.naive.durationMs },
          optimized: { metric: m1.optimized.queries, durationMs: m1.optimized.durationMs },
          unit: 'queries',
          detail: {
            queryReductionPercent: m1.queryReductionPercent,
            speedup: m1.speedup,
            sameData: m1.sameData,
            queries: m1Queries,
          },
        },
        {
          id: 'm2-concurrency',
          title: 'Carrera de concurrencia',
          kind: 'invariant',
          naive: { metric: m2Naive.successes, durationMs: m2Naive.durationMs },
          optimized: { metric: m2Optimized.successes, durationMs: m2Optimized.durationMs },
          unit: 'reservas exitosas',
          detail: {
            stock: m2Naive.stock,
            attempts: m2Naive.attempts,
            naiveFinalStock: m2Naive.finalStock,
            naiveConsistent: m2Naive.consistent,
            optimizedFinalStock: m2Optimized.finalStock,
            optimizedConsistent: m2Optimized.consistent,
          },
        },
      ],
    });
    return;
  }

  if (url.pathname === '/api/v1/health-summary') {
    // Resumen del estado para la cabecera del dashboard.
    const status = await healthStatus();
    // pool.query devuelve el resultado completo: { rows, rowCount, ... }.
    // No se desestructura como { query } porque query es la promesa, no el
    // resultado: eso rompia con 'Cannot read properties of undefined'.
    const ordersResult = await pool.query<{ total: string }>(
      'SELECT count(*)::text AS total FROM orders',
    );
    const itemsResult = await pool.query<{ total: string }>(
      'SELECT count(*)::text AS total FROM order_items',
    );

    sendJson(res, 200, {
      status: status.status,
      uptimeSeconds: status.uptimeSeconds,
      dependencies: status.checks,
      dataset: {
        orders: Number(ordersResult.rows[0]?.total ?? 0),
        orderItems: Number(itemsResult.rows[0]?.total ?? 0),
      },
    });
    return;
  }

  if (url.pathname === '/api/v1/compare') {
    const { compareNPlusOne } = await import('./modules/m1-n-plus-one/orders-loader.js');
    const limit = Number(url.searchParams.get('limit') ?? 100);
    const comparison = await compareNPlusOne(pool, limit);
    sendJson(res, 200, comparison);
    return;
  }

  sendJson(res, 404, { error: 'not_found', path: url.pathname });
}

let requestCount = 0;
let errorCount = 0;

async function main(): Promise<void> {
  pool = createPool();

  const server = createServer((req, res) => {
    requestCount += 1;
    void handle(req, res).catch((error: unknown) => {
      errorCount += 1;
      console.error('[http] error no manejado:', (error as Error).message);
      if (!res.headersSent) {
        sendJson(res, 500, {
          type: 'https://example.internal/problems/internal-error',
          title: 'Internal Server Error',
          status: 500,
          detail: 'The request could not be completed.',
        });
      }
    });
  });

  server.listen(PORT, () => {
    console.log(`[http] Performance Lab escuchando en http://localhost:${PORT}`);
    console.log('[http]   GET /health');
    console.log('[http]   GET /metrics');
    console.log('[http]   GET /api/v1/orders?mode=naive|optimized');
    console.log('[http]   GET /api/v1/compare');
  });

  // Shutdown limpio: cerrar el pool y el servidor antes de salir. Sin esto,
  // el contenedor muere con conexiones abiertas.
  const shutdown = (signal: string): void => {
    console.log(`[http] ${signal} recibido, cerrando...`);
    server.close(() => {
      void pool?.end().finally(() => process.exit(0));
    });
    // Si el cierre se atasca, se fuerza la salida.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main();
