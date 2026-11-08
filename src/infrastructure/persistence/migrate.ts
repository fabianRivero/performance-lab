import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createPool, type InstrumentedPool } from './database.js';

/**
 * Runner de migraciones.
 *
 * Cada migracion es un archivo .sql en db/migrations y se aplica en orden
 * lexicografico. El registro de aplicadas vive en la tabla `_migrations`, lo
 * que hace el proceso idempotente: correr bootstrap dos veces no duplica nada.
 */

const MIGRATIONS_DIR = process.env['MIGRATIONS_DIR'] ?? join(process.cwd(), 'db', 'migrations');

async function ensureMigrationsTable(pool: InstrumentedPool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name       TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function appliedMigrations(pool: InstrumentedPool): Promise<Set<string>> {
  const result = await pool.query<{ name: string }>('SELECT name FROM _migrations');
  return new Set(result.rows.map((row) => row.name));
}

export async function runMigrations(pool: InstrumentedPool = createPool()): Promise<void> {
  await ensureMigrationsTable(pool);

  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

  if (files.length === 0) {
    console.log('[migrate] No hay migraciones que aplicar.');
    return;
  }

  const applied = await appliedMigrations(pool);
  let count = 0;

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[migrate] skip  ${file} (ya aplicada)`);
      continue;
    }

    const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf-8');

    // Cada migracion es atomica: si falla, no queda registrada a medias.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`[migrate] applied ${file}`);
      count += 1;
    } catch (error) {
      await client.query('ROLLBACK');
      console.error(`[migrate] FALLO ${file}:`, (error as Error).message);
      throw error;
    } finally {
      client.release();
    }
  }

  console.log(`[migrate] ${count} migracion(es) aplicada(s).`);
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const pool = createPool();
  runMigrations(pool)
    .then(async () => {
      await pool.end();
      process.exit(0);
    })
    .catch(async (error: unknown) => {
      console.error(error);
      await pool.end();
      process.exit(1);
    });
}
