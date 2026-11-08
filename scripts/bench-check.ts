import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPool } from '../src/infrastructure/persistence/database.js';
import { compareNPlusOne } from '../src/modules/m1-n-plus-one/orders-loader.js';

/**
 * Verificacion de regresion de benchmarks.
 *
 * Compara el resultado actual contra el baseline versionado y falla si:
 *   - el numero de queries del modo optimizado aumento (regresion real);
 *   - el numero de queries del modo naive aumento (el antipatron se dispara);
 *   - los dos modos devuelven datos distintos (el benchmark dejo de medir);
 *   - la latencia supero el umbral permitido sobre el baseline.
 *
 * El umbral de latencia es relativo (porcentaje sobre el baseline) porque
 * las maquinas de CI son mas lentas y mas rapidas que las de desarrollo.
 * El numero de queries, en cambio, es absoluto: no depende del hardware.
 */

const BASELINE_PATH = join(process.cwd(), 'benchmarks', 'baseline.json');

// Tolerancia de latencia sobre el baseline, en porcentaje.
const LATENCY_TOLERANCE_PERCENT = 50;

// Queries permitidos por encima del baseline. Cero en la practica:
// cualquier aumento es una regresion.
const QUERY_TOLERANCE = 0;

interface Baseline {
  naive: { queries: number; durationMs: number };
  optimized: { queries: number; durationMs: number };
  queryReductionPercent: number;
}

async function main(): Promise<void> {
  let baseline: Baseline;
  try {
    baseline = JSON.parse(await readFile(BASELINE_PATH, 'utf-8')) as Baseline;
  } catch {
    console.error(
      '[bench-check] No se encontro el baseline. Ejecuta `npm run bench` para generarlo.',
    );
    process.exit(1);
  }

  const pool = createPool();
  try {
    const current = await compareNPlusOne(pool, 100);
    const failures: string[] = [];

    if (!current.sameData) {
      failures.push(
        'Los modos naive y optimizado devuelven datos distintos: el benchmark dejo de ser valido.',
      );
    }

    const naiveDelta = current.naive.queries - baseline.naive.queries;
    if (naiveDelta > QUERY_TOLERANCE) {
      failures.push(
        `Regresion en el modo naive: ${current.naive.queries} queries (baseline ${baseline.naive.queries}, +${naiveDelta}).`,
      );
    }

    const optimizedDelta = current.optimized.queries - baseline.optimized.queries;
    if (optimizedDelta > QUERY_TOLERANCE) {
      failures.push(
        `Regresion en el modo optimizado: ${current.optimized.queries} queries (baseline ${baseline.optimized.queries}, +${optimizedDelta}).`,
      );
    }

    const maxLatency = baseline.optimized.durationMs * (1 + LATENCY_TOLERANCE_PERCENT / 100);
    if (current.optimized.durationMs > maxLatency) {
      failures.push(
        `Latencia del modo optimizado: ${current.optimized.durationMs.toFixed(1)} ms supera el umbral de ${maxLatency.toFixed(1)} ms (baseline ${baseline.optimized.durationMs} ms + ${LATENCY_TOLERANCE_PERCENT}%).`,
      );
    }

    console.log('[bench-check] Baseline:');
    console.log(`  naive      ${baseline.naive.queries} queries / ${baseline.naive.durationMs} ms`);
    console.log(
      `  optimizado ${baseline.optimized.queries} queries / ${baseline.optimized.durationMs} ms`,
    );
    console.log('[bench-check] Actual:');
    console.log(
      `  naive      ${current.naive.queries} queries / ${current.naive.durationMs.toFixed(1)} ms`,
    );
    console.log(
      `  optimizado ${current.optimized.queries} queries / ${current.optimized.durationMs.toFixed(1)} ms`,
    );
    console.log('');

    if (failures.length > 0) {
      console.error('[bench-check] FALLO:');
      for (const failure of failures) {
        console.error(`  - ${failure}`);
      }
      process.exit(1);
    }

    console.log('[bench-check] OK: sin regresiones.');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('[bench-check] Error:', (error as Error).message);
  process.exit(1);
});
