import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createPool } from '../../src/infrastructure/persistence/database.js';

/**
 * Test de smoke del servidor HTTP.
 *
 * Levanta el servidor real, espera a que responda y verifica los endpoints
 * que el Dockerfile y la CI dan porSender: /health, /metrics y la API de
 * benchmark. Un smoke test que no arranca la app real no verifica nada.
 */

const PORT = 3100;
const BASE_URL = `http://localhost:${PORT}`;

let server: ChildProcess;
let pool: ReturnType<typeof createPool>;

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE_URL}/health`);
      if (response.status === 200 || response.status === 503) {
        return;
      }
    } catch {
      // El servidor aun no escucha.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`El servidor no respondio en ${timeoutMs} ms`);
}

beforeAll(async () => {
  pool = createPool({
    connectionString:
      process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev',
    maxConnections: 3,
    statementTimeoutMs: 10_000,
  });
  await pool.query('SELECT 1');
  await pool.end();

  server = spawn('npx', ['tsx', 'src/main.ts'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
    shell: true,
  });

  await waitForServer();
}, 60_000);

afterAll(() => {
  server?.kill();
});

describe('smoke: servidor HTTP', () => {
  it('GET /health responde con el estado de las dependencias', async () => {
    const response = await fetch(`${BASE_URL}/health`);
    expect([200, 503]).toContain(response.status);

    const body = (await response.json()) as {
      status: string;
      uptimeSeconds: number;
      checks: { database: { ok: boolean }; redis: { ok: boolean } };
    };

    expect(body.status).toBe('ok');
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.checks.database.ok).toBe(true);
    expect(body.checks.redis.ok).toBe(true);
  });

  it('GET /metrics expone metricas en formato Prometheus', async () => {
    const response = await fetch(`${BASE_URL}/metrics`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/plain');

    const body = await response.text();
    expect(body).toContain('# HELP');
    expect(body).toContain('# TYPE');
    expect(body).toContain('perf_lab_http_requests_total');
    expect(body).toContain('perf_lab_uptime_seconds');
  });

  it('GET /api/v1/orders en modo optimizado usa 2 consultas', async () => {
    const response = await fetch(`${BASE_URL}/api/v1/orders?mode=optimized&limit=100`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      mode: string;
      metrics: { queries: number };
      orders: unknown[];
    };

    expect(body.mode).toBe('optimized');
    expect(body.metrics.queries).toBe(2);
    expect(body.orders).toHaveLength(100);
  });

  it('GET /api/v1/orders en modo naive usa 301 consultas', async () => {
    const response = await fetch(`${BASE_URL}/api/v1/orders?mode=naive&limit=100`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as { metrics: { queries: number } };
    expect(body.metrics.queries).toBe(301);
  });

  it('GET /api/v1/compare devuelve la comparativa con los mismos datos', async () => {
    const response = await fetch(`${BASE_URL}/api/v1/compare?limit=100`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      naive: { queries: number };
      optimized: { queries: number };
      queryReductionPercent: number;
      sameData: boolean;
    };

    expect(body.naive.queries).toBe(301);
    expect(body.optimized.queries).toBe(2);
    expect(body.queryReductionPercent).toBeGreaterThan(99);
    expect(body.sameData).toBe(true);
  });

  it('devuelve 404 con problem+json para una ruta desconocida', async () => {
    const response = await fetch(`${BASE_URL}/ruta-inexistente`);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
  });
});
