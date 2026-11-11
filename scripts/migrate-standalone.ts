import { Pool } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Runner de migraciones standalone, para el entrypoint del contenedor.
 *
 * POR QUE UN SCRIPT ADEMAS DE `npm run migrate`
 * ------------------------------------------------
 * El script de npm usa `tsx`, que es una dependencia de DESARROLLO. En la
 * imagen de produccion solo se instalan las dependencias de runtime, asi
 * que `tsx` no existe ahi y `npm run migrate` falla.
 *
 * Esta version esta compilada a JavaScript con tsc (esta en dist/), asi que
 * funciona en la imagen final sin nada extra.
 *
 * Es el mismo algoritmo que src/infrastructure/persistence/migrate.ts, con
 * la diferencia de que lee las migraciones de disco y no depende de tsx.
 */

const MIGRATIONS_DIR = process.env['MIGRATIONS_DIR'] ?? '/app/db/migrations';

async function ensureMigrationsTable(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name       TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function appliedMigrations(pool: Pool): Promise<Set<string>> {
  const result = await pool.query<{ name: string }>('SELECT name FROM _migrations');
  return new Set(result.rows.map((row) => row.name));
}

async function waitForDatabase(pool: Pool, maxAttempts = 30): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }
      console.log(`[migrate] Base de datos no lista, reintento ${attempt}/${maxAttempts}...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

async function main(): Promise<void> {
  const pool = new Pool({
    connectionString: process.env['DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev',
    max: 5,
    statement_timeout: 30_000,
  });

  try {
    await waitForDatabase(pool);
    await ensureMigrationsTable(pool);

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((file) => file.endsWith('.sql') && !file.endsWith('.down.sql'))
      .sort();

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
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('[migrate] Error:', (error as Error).message);
  process.exit(1);
});
