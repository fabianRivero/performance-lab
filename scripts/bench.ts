import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createPool } from '../src/infrastructure/persistence/database.js';
import { compareNPlusOne } from '../src/modules/m1-n-plus-one/orders-loader.js';

/**
 * Benchmark del modulo M1 (N+1 Query Explosion).
 *
 * Produce:
 *   1. El reporte comparativo en stdout.
 *   2. `benchmarks/baseline.json` con las cifras de referencia.
 *
 * El baseline es lo que permite el job de regresion de la CI: si el numero de
 * consultas o la latencia suben por encima del umbral, la CI falla. Sin
 * baseline, un benchmark es solo una captura de pantalla.
 */

const BASELINE_PATH = join(process.cwd(), 'benchmarks', 'baseline.json');

export interface BenchmarkBaseline {
  module: string;
  recordedAt: string;
  orderCount: number;
  naive: { queries: number; durationMs: number };
  optimized: { queries: number; durationMs: number };
  queryReductionPercent: number;
  speedup: number;
}

async function main(): Promise<void> {
  const pool = createPool();
  try {
    const comparison = await compareNPlusOne(pool, 100);

    if (!comparison.sameData) {
      console.error('[bench] ABORTADO: los dos modos devuelven datos distintos.');
      console.error('[bench] Un benchmark que compara datos distintos no mide nada.');
      process.exit(1);
    }

    const naive = comparison.naive;
    const optimized = comparison.optimized;

    console.log('');
    console.log('=== M1: N+1 Query Explosion ===');
    console.log(
      `  Modo naive      : ${String(naive.queries).padStart(4)} queries  ${naive.durationMs.toFixed(1)} ms`,
    );
    console.log(
      `  Modo optimizado : ${String(optimized.queries).padStart(4)} queries  ${optimized.durationMs.toFixed(1)} ms`,
    );
    console.log(
      `  Reduccion       : ${comparison.queryReductionPercent.toFixed(1)}% menos queries`,
    );
    console.log(`  Speedup         : ${comparison.speedup.toFixed(2)}x`);
    console.log(`  Datos identicos : ${comparison.sameData ? 'si' : 'NO'}`);
    console.log('');

    const baseline: BenchmarkBaseline = {
      module: 'm1-n-plus-one',
      recordedAt: new Date().toISOString(),
      orderCount: 100,
      naive: { queries: naive.queries, durationMs: Number(naive.durationMs.toFixed(2)) },
      optimized: {
        queries: optimized.queries,
        durationMs: Number(optimized.durationMs.toFixed(2)),
      },
      queryReductionPercent: Number(comparison.queryReductionPercent.toFixed(2)),
      speedup: Number(comparison.speedup.toFixed(3)),
    };

    await mkdir(dirname(BASELINE_PATH), { recursive: true });
    await writeFile(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf-8');
    console.log(`[bench] Baseline escrito en ${BASELINE_PATH}`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('[bench] Error:', (error as Error).message);
  process.exit(1);
});
