import Redis from 'ioredis';

/**
 * Conexion a Redis para el Performance Lab.
 *
 * Redis cumple dos roles en este proyecto:
 *   1. Cache de resultados de queries (modulo M1).
 *   2. Cola de trabajos en background (modulo M4: ciclo HTTP no bloqueante).
 */

export interface RedisConfig {
  url: string;
  keyPrefix: string;
}

export function redisConfigFromEnv(): RedisConfig {
  return {
    url: process.env['REDIS_URL'] ?? 'redis://localhost:6379',
    // Prefijo por proyecto: evita colisiones con otras apps en el mismo Redis.
    keyPrefix: process.env['REDIS_PREFIX'] ?? 'perf-lab:',
  };
}

export function createRedis(config = redisConfigFromEnv()): Redis {
  const client = new Redis(config.url, {
    keyPrefix: config.keyPrefix,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    // Falla rapido en vez de colgar el proceso si Redis no esta disponible.
    connectTimeout: 5_000,
    retryStrategy: (times) => Math.min(times * 200, 3_000),
  });

  // Sin esto, un error de conexion en Redis mata el proceso entero.
  client.on('error', (error: Error) => {
    console.error('[redis] error:', error.message);
  });

  return client;
}
