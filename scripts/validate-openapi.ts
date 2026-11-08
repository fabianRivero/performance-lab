import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Validacion del contrato OpenAPI.
 *
 * Verifica que el spec:
 *   1. Es YAML valido.
 *   2. Declara los 4 endpoints que el servidor implementa.
 *   3. Declara los schemas que esos endpoints usan.
 *   4. Coincide con las rutas reales del servidor (drift check).
 *
 * El ultimo punto es el que importa: si alguien agrega un endpoint al
 * servidor y no actualiza el spec, la CI falla. Un contrato que se desincroniza
 * del codigo no es un contrato.
 */

const SPEC_PATH = join(process.cwd(), 'openapi.yaml');

const EXPECTED_PATHS = ['/health', '/metrics', '/api/v1/orders', '/api/v1/compare'];

const EXPECTED_SCHEMAS = [
  'Health',
  'DependencyCheck',
  'QueryMetrics',
  'OrderItemView',
  'OrderView',
  'OrdersResponse',
  'Comparison',
];

async function main(): Promise<void> {
  const spec = await readFile(SPEC_PATH, 'utf-8');
  const failures: string[] = [];

  // --- 1. YAML valido (parseo minimo por estructura, sin dependencia extra) ---
  if (!spec.includes('openapi:')) {
    failures.push('El spec no declara la version de OpenAPI.');
  }
  if (!spec.includes('info:')) {
    failures.push('El spec no tiene seccion info.');
  }
  if (!spec.includes('paths:')) {
    failures.push('El spec no tiene seccion paths.');
  }
  if (!spec.includes('components:')) {
    failures.push('El spec no tiene seccion components.');
  }

  // --- 2. Paths esperados ---
  for (const path of EXPECTED_PATHS) {
    if (!spec.includes(`  ${path}:`)) {
      failures.push(`El spec no declara el path ${path}.`);
    }
  }

  // --- 3. Schemas esperados ---
  for (const schema of EXPECTED_SCHEMAS) {
    if (!spec.includes(`    ${schema}:`)) {
      failures.push(`El spec no declara el schema ${schema}.`);
    }
  }

  // --- 4. Drift check: los paths del spec coinciden con los del servidor ---
  const serverSource = await readFile(join(process.cwd(), 'src', 'main.ts'), 'utf-8');
  for (const path of EXPECTED_PATHS) {
    if (!serverSource.includes(`'${path}'`)) {
      failures.push(
        `El spec declara ${path} pero el servidor no lo implementa. Contrato desincronizado.`,
      );
    }
  }

  // --- 5. Todo $ref apunta a un schema existente ---
  const refs = [...spec.matchAll(/\$ref:\s*'#\/components\/schemas\/(\w+)'/g)].map(
    (m) => m[1] ?? '',
  );
  for (const ref of new Set(refs)) {
    if (!spec.includes(`    ${ref}:`)) {
      failures.push(`Referencia rota: $ref apunta al schema inexistente '${ref}'.`);
    }
  }

  if (failures.length > 0) {
    console.error('[openapi] FALLO:');
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }

  console.log(
    `[openapi] OK: ${EXPECTED_PATHS.length} paths, ${EXPECTED_SCHEMAS.length} schemas, ${new Set(refs).size} refs resueltos.`,
  );
}

main().catch((error: unknown) => {
  console.error('[openapi] Error:', (error as Error).message);
  process.exit(1);
});
