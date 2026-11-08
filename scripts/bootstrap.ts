/**
 * Bootstrap: deja el entorno completo operativo desde un repo limpio.
 *
 * Secuencia:
 *   1. Levanta Postgres y Redis (docker compose up -d --wait)
 *   2. Aplica las migraciones
 *   3. Carga el seed determinista
 *
 * Es idempotente: correrlo dos veces deja el mismo estado.
 * Es el criterio 1 de §8.2 del plan: "arranque en un comando".
 */

import { spawn } from 'node:child_process';
import { runMigrations } from '../src/infrastructure/persistence/migrate.js';
import { seed } from '../src/infrastructure/persistence/seed.js';
import { createPool } from '../src/infrastructure/persistence/database.js';

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', shell: true });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} ${args.join(' ')} termino con codigo ${code}`));
      }
    });
  });
}

async function main(): Promise<void> {
  console.log('[bootstrap] 1/3 Levantando Postgres y Redis...');
  await run('docker', ['compose', 'up', '-d', '--wait']);

  console.log('\n[bootstrap] 2/3 Aplicando migraciones...');
  const pool = createPool();
  await runMigrations(pool);

  console.log('\n[bootstrap] 3/3 Cargando seed...');
  await seed(pool);
  await pool.end();

  console.log('\n[bootstrap] Entorno listo.');
  console.log('  Postgres: postgresql://app:app@localhost:5432/app_dev');
  console.log('  Redis:   redis://localhost:6379');
  console.log('\n  Siguiente paso: npm run test:integration');
}

main().catch((error: unknown) => {
  console.error('\n[bootstrap] FALLO:', (error as Error).message);
  process.exit(1);
});
