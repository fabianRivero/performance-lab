import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { createPool } from '../../src/infrastructure/persistence/database.js';
import {
  clearJobs,
  createReportWork,
  drainQueue,
  generateReportAsync,
  generateReportBlocking,
  getJobStatus,
  queueLength,
  runWorkerOnce,
} from '../../src/modules/m4-async-workers/report-queue.js';
import {
  ALLOWED_TRANSITIONS,
  canTransition,
  createJob,
  executeJob,
  InvalidJobTransitionError,
  MAX_JOB_ATTEMPTS,
  nextStateAfterFailure,
  selectJobs,
  transition,
} from '../../src/domain/jobs/job.js';

/**
 * Modulo M4 - Ciclo HTTP bloqueante vs. workers en background.
 *
 * La asercion central compara el TIEMPO DE RESPUESTA del request entre los
 * dos modos, con el mismo trabajo pesado. El modo asincronico tiene que
 * responder mucho antes: esa es toda la diferencia entre un servicio que
 * se cae con trafico y uno que no.
 */

const REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://localhost:6379';
const WORK_MS = 120;

let redis: Redis;

beforeAll(async () => {
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 3 });
  await redis.ping();
});

afterAll(async () => {
  await redis?.quit();
});

beforeEach(async () => {
  await clearJobs(redis);
});

describe('M4: dominio de trabajos', () => {
  it('las transiciones validas son las documentadas', () => {
    expect(ALLOWED_TRANSITIONS.pending).toEqual(['running']);
    expect(ALLOWED_TRANSITIONS.running).toEqual(['completed', 'failed']);
    expect(ALLOWED_TRANSITIONS.failed).toEqual(['pending']);
    expect(ALLOWED_TRANSITIONS.completed).toEqual([]);
  });

  it('rechaza transiciones invalidas', () => {
    expect(canTransition('pending', 'completed')).toBe(false);
    expect(canTransition('completed', 'pending')).toBe(false);
    expect(canTransition('running', 'pending')).toBe(false);
    expect(() => transition('pending', 'completed')).toThrow(InvalidJobTransitionError);
  });

  it('el error de transicion dice cuales eran las validas', () => {
    try {
      transition('pending', 'completed');
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect((error as Error).message).toContain('running');
    }
  });

  it('un trabajo agotado no se reintenta', () => {
    const job = {
      ...createJob('j1', 'generate-report', {}),
      status: 'failed' as const,
      attempt: 3,
    };
    expect(() => nextStateAfterFailure(job)).toThrow();
  });

  it('un trabajo fallido con intentos disponibles se reencola', () => {
    const job = {
      ...createJob('j1', 'generate-report', {}),
      status: 'failed' as const,
      attempt: 1,
    };
    expect(nextStateAfterFailure(job)).toBe('pending');
  });

  it('selecciona por prioridad y antiguedad', () => {
    const old = createJob('a', 'generate-report', {}, 'normal', new Date('2026-01-01'));
    const recent = createJob('b', 'generate-report', {}, 'normal', new Date('2026-06-01'));
    const high = createJob('c', 'generate-report', {}, 'high', new Date('2026-06-01'));
    const low = createJob('d', 'generate-report', {}, 'low', new Date('2026-01-01'));

    const selected = selectJobs([low, recent, old, high], 3);

    expect(selected[0]?.id).toBe('c'); // high primero
    expect(selected[1]?.id).toBe('a'); // normal mas antiguo
    expect(selected[2]?.id).toBe('b'); // normal mas reciente
  });

  it('executeJob aplica las transiciones correctas en el exito', async () => {
    const job = createJob('j1', 'generate-report', {});
    const result = await executeJob(job, async () => undefined);

    expect(result.succeeded).toBe(true);
    expect(result.job.status).toBe('completed');
    expect(result.job.attempt).toBe(1);
  });

  it('executeJob aplica las transiciones correctas en el fallo', async () => {
    const job = createJob('j1', 'generate-report', {});
    const result = await executeJob(job, async () => {
      throw new Error('boom');
    });

    expect(result.succeeded).toBe(false);
    expect(result.job.status).toBe('failed');
    expect(result.job.lastError).toBe('boom');
  });
});

describe('M4: comparacion de modos', () => {
  it('el modo bloqueante tarda lo que dura el trabajo', async () => {
    const pool = createPool();
    const work = createReportWork(WORK_MS);

    const response = await generateReportBlocking(work);

    expect(response.statusCode).toBe(200);
    expect(response.jobStatus).toBe('completed');
    expect(response.result).toBe('reporte generado');
    // El request espero al trabajo: eso es exactamente el problema.
    expect(response.durationMs).toBeGreaterThanOrEqual(WORK_MS - 10);
    await pool.end();
  });

  it('el modo asincronico responde antes que el trabajo', async () => {
    const pool = createPool();

    const response = await generateReportAsync(redis);

    expect(response.statusCode).toBe(202);
    expect(response.jobStatus).toBe('pending');
    // El request NO espero al trabajo: por eso responde en milisegundos.
    expect(response.durationMs).toBeLessThan(WORK_MS / 2);
    await pool.end();
  });

  it('el modo asincronico responde al menos 5 veces mas rapido', async () => {
    const pool = createPool();
    const work = createReportWork(WORK_MS);

    const blocking = await generateReportBlocking(work);
    const async_ = await generateReportAsync(redis);

    expect(async_.durationMs).toBeLessThan(blocking.durationMs / 5);
    await pool.end();
  });

  it('el trabajo encolado se ejecuta cuando corre el worker', async () => {
    const pool = createPool();
    const work = createReportWork(10);

    const response = await generateReportAsync(redis);
    expect(await queueLength(redis)).toBe(1);

    const result = await runWorkerOnce(redis, work);

    expect(result.processed).toBe(1);
    expect(result.succeeded).toBe(1);

    const status = await getJobStatus(redis, response.jobId);
    expect(status?.status).toBe('completed');
    await pool.end();
  });

  it('el estado del trabajo se puede consultar (el 202 es usable)', async () => {
    const pool = createPool();
    const work = createReportWork(10);

    const response = await generateReportAsync(redis);

    // Antes de que el worker corra, el estado existe y es pending.
    const before = await getJobStatus(redis, response.jobId);
    expect(before?.status).toBe('pending');
    expect(before?.type).toBe('generate-report');

    await drainQueue(redis, work);

    const after = await getJobStatus(redis, response.jobId);
    expect(after?.status).toBe('completed');
    await pool.end();
  });

  it('varias peticiones concurrentes no bloquean el servidor', async () => {
    const pool = createPool();

    // 10 peticiones simultaneas. En modo asincronico, las 10 responden
    // casi al mismo tiempo porque cada una solo encola.
    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => generateReportAsync(redis)),
    );
    const elapsed = Date.now() - started;

    expect(responses).toHaveLength(10);
    expect(responses.every((r) => r.statusCode === 202)).toBe(true);
    // Si fueran bloqueantes, 10 x 120ms serian mas de 1 segundo.
    expect(elapsed).toBeLessThan(WORK_MS);
    await pool.end();
  });

  it('el worker procesa la cola completa', async () => {
    const pool = createPool();
    const work = createReportWork(5);

    for (let i = 0; i < 5; i += 1) {
      await generateReportAsync(redis);
    }
    expect(await queueLength(redis)).toBe(5);

    const result = await drainQueue(redis, work);

    expect(result.processed).toBe(5);
    expect(result.succeeded).toBe(5);
    expect(await queueLength(redis)).toBe(0);
    await pool.end();
  });

  it('un trabajo que falla se reintenta y se agota el limite', async () => {
    const pool = createPool();
    let attempts = 0;
    const failingWork = async () => {
      attempts += 1;
      throw new Error('fallo simulado');
    };

    const response = await generateReportAsync(redis, {});

    // Cada pasada de worker ejecuta el intento y lo reencola.
    for (let i = 0; i < MAX_JOB_ATTEMPTS; i += 1) {
      await runWorkerOnce(redis, failingWork);
    }

    // Tras agotar los intentos, el trabajo NO vuelve a la cola.
    expect(await queueLength(redis)).toBe(0);

    // Y se ejecutaron exactamente MAX_JOB_ATTEMPTS intentos: ni uno mas
    // (el limite es lo que evita el ciclo infinito) ni uno menos (el
    // reintento tiene que ocurrir).
    expect(attempts).toBe(MAX_JOB_ATTEMPTS);

    // Y su estado final es failed, con el error registrado y el conteo de
    // intentos: un trabajo que fallo siempre tiene que quedar marcado como
    // tal, no desaparecer en silencio.
    const status = await getJobStatus(redis, response.jobId);
    expect(status?.status).toBe('failed');
    expect(status?.attempt).toBeGreaterThanOrEqual(1);
    expect(status?.error).toBeTruthy();

    await pool.end();
  });
});
