import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Redis from 'ioredis';
import { createRedis } from '../../src/infrastructure/cache/redis.js';

/**
 * Test de integracion real contra Redis.
 *
 * Valida los dos roles de Redis en el proyecto: cache (M1) y cola de
 * trabajos en background (M4).
 */

const TEST_REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://localhost:6379';

let redis: Redis;

beforeAll(async () => {
  redis = createRedis({
    url: TEST_REDIS_URL,
    keyPrefix: 'perf-lab-test:',
  });

  try {
    await redis.ping();
  } catch {
    throw new Error(
      `No se pudo conectar a Redis en ${TEST_REDIS_URL}.\n` +
        'Levantar el stack con: docker compose up -d',
    );
  }
});

afterAll(async () => {
  await redis?.quit();
});

describe('integracion con Redis real', () => {
  it('responde PING', async () => {
    expect(await redis.ping()).toBe('PONG');
  });

  it('guarda y lee un valor (cache, modulo M1)', async () => {
    await redis.set('cache-key', 'cached-value', 'EX', 60);
    expect(await redis.get('cache-key')).toBe('cached-value');
  });

  it('respeta el TTL configurado', async () => {
    await redis.set('ttl-key', 'v', 'EX', 1);
    const ttl = await redis.ttl('ttl-key');
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(1);
  });

  it('aplica el keyPrefix del proyecto', async () => {
    await redis.set('prefixed', 'x');

    // ioredis aplica el keyPrefix automaticamente en cada comando, asi que
    // la clave logica 'prefixed' se guarda en el servidor como
    // 'perf-lab-test:prefixed'. Por eso el EXISTS va con la clave LOGICA.
    expect(await redis.exists('prefixed')).toBe(1);

    // Y para verificar el nombre real en el servidor hay que usar KEYS con el
    // patron completo: 'keys' NO recibe prefijo (ioredis lo omite en KEYS).
    const keys = await redis.keys('perf-lab-test:prefixed');
    expect(keys).toContain('perf-lab-test:prefixed');
  });

  it('encola un trabajo en background (modulo M4)', async () => {
    // Una lista de Redis es la cola mas simple que demuestra el patron
    // 'el request responde 202 y el trabajo sigue vivo'.
    await redis.rpush('jobs', JSON.stringify({ type: 'generate-report' }));
    const length = await redis.llen('jobs');
    expect(length).toBe(1);

    const popped = await redis.rpop('jobs');
    expect(popped).toContain('generate-report');
  });

  it('elimina el cache cuando se invalida', async () => {
    await redis.set('invalidate-me', 'v');
    await redis.del('invalidate-me');
    expect(await redis.get('invalidate-me')).toBeNull();
  });
});
