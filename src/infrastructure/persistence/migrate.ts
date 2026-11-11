import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPool, type InstrumentedPool } from './database.js';

/**
 * Runner de migraciones.
 *
 * Cada migracion es un archivo .sql en db/migrations y se aplica en orden
 * lexicografico. El registro de aplicadas vive en la tabla `_migrations`, lo
 * que hace el proceso idempotente: correr bootstrap dos veces no duplica nada.
 */

/**
 * Indica si este modulo se esta ejecutando como script principal.
 *
 * Compara la ruta del modulo con la del script en ejecucion, normalizando
 * separadores y resolviendo enlaces simbolicos. La comparacion ingenua con
 * `file://${process.argv[1]}` falla en Windows: la ruta del script tiene
 * backslashes y el prefijo queda como "file://C:/..." en vez de
 * "file:///C:/...", con lo que el guard nunca se cumple.
 */
export function isMainModule(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }

  try {
    const modulePath = fileURLToPath(moduleUrl);
    const entryPath = resolve(entry);
    return modulePath === entryPath;
  } catch {
    return false;
  }
}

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

/**
 * Revierte la ultima migracion aplicada.
 *
 * El plan (§8.2, criterio 7) pide migraciones "versionadas y reversibles".
 * El rollback busca el archivo `.down.sql` correspondiente: si existe, lo
 * ejecuta y quita el registro de `_migrations`.
 *
 * Si no hay `.down.sql`, la migracion se considera irreversible y se lanza
 * un error explicito en vez de fingir que se revirtio.
 */
export async function rollbackLastMigration(
  pool: InstrumentedPool = createPool(),
): Promise<string | undefined> {
  const result = await pool.query<{ name: string }>(
    'SELECT name FROM _migrations ORDER BY applied_at DESC, name DESC LIMIT 1',
  );

  const last = result.rows[0];
  if (!last) {
    return undefined;
  }

  const downName = last.name.replace(/\.sql$/, '.down.sql');
  const downPath = join(MIGRATIONS_DIR, downName);

  let downSql: string;
  try {
    downSql = await readFile(downPath, 'utf-8');
  } catch {
    throw new Error(`La migracion ${last.name} no es reversible: falta ${downName}.`);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(downSql);
    await client.query('DELETE FROM _migrations WHERE name = $1', [last.name]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  return last.name;
}

export async function runMigrations(pool: InstrumentedPool = createPool()): Promise<void> {
  await ensureMigrationsTable(pool);

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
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

// Deteccion de "ejecutado como script principal".
//
// La comparacion ingenua con `file://${argv[1]}` NO funciona en Windows:
// argv[1] es una ruta con backslashes y el resultado es "file://C:/..." en
// lugar de "file:///C:/...", con lo que el guard nunca se cumple y el
// script no hace nada. Se compara la ruta resuelta del modulo con la del
// script, que es la forma que funciona en las tres plataformas.
if (isMainModule(import.meta.url)) {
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
