# Cómo Probar el Performance Lab

Guía práctica para ejecutar y verificar el proyecto tal como está.
Todo lo de acá está **verificado**: los comandos existen en `package.json` y los
resultados son los observados en esta máquina.

---

## 0. Requisitos

| Herramienta    | Versión | Estado verificado                 |
| :------------- | :------ | :-------------------------------- |
| Node.js        | 22 LTS  | ✅ v22.23.4 (el `.nvmrc` lo fija) |
| Docker Desktop | 4.98.0  | ✅ v29.9.2, motor arrancado       |
| Git            | 2.56.0  | ✅                                |

```bash
node -v        # v22.23.4
docker -v      # Docker version 29.9.2
```

> Si `node -v` te muestra v26, tenés la versión default de `fnm` en vez de la del
> proyecto. Fijala con: `fnm use` (lee el `.nvmrc`).

---

## 1. El arranque en un comando

```bash
npm run bootstrap
```

Eso hace tres cosas: levanta Postgres y Redis, aplica las migraciones y carga
el seed. **Es idempotente**: correrlo dos veces deja el mismo estado.

Salida esperada:

```
[bootstrap] 1/3 Levantando Postgres y Redis...
[bootstrap] 2/3 Aplicando migraciones...
[migrate] applied 0001_inicial.sql
[bootstrap] 3/3 Cargando seed...
[seed] Listo: 100 pedidos, 200 items.
[bootstrap] Entorno listo.
```

**Qué crea el seed:** 100 pedidos × 2 items, 50 productos, 50 filas de
inventario con stock 100. Ese volumen es exacto a propósito: el módulo M1
necesita 100 pedidos con relaciones para que la comparativa sea 301 → 2.

---

## 2. La suite completa de tests

```bash
npm run test:unit          # 13 tests, sin base de datos
npm run test:integration   # 40 tests, contra Postgres y Redis reales
```

O todo junto:

```bash
npm test
```

**Resultado verificado:** 53 tests en verde (13 unitarios + 40 de integración).

> **Nota sobre la configuracion:** hay dos configs de Vitest, y cada suite usa el suyo.
> `vitest.config.ts` incluye solo `tests/unit`; `vitest.integration.config.ts` incluye solo
> `tests/integration` y desactiva el paralelismo de archivos (los tests de integracion
> comparten contenedores). Por eso los scripts pasan `--config` de forma explicita: con el
> config por defecto, `npm run test:integration` no encuentra archivos.

### Qué cubre cada grupo

| Archivo                                    | Qué prueba                                                        |
| :----------------------------------------- | :---------------------------------------------------------------- |
| `tests/unit/domain/inventory.test.ts`      | El dominio puro: invariantes, `RangeError`, `evaluateReservation` |
| `tests/unit/harness.test.ts`               | Que la cadena de herramientas funciona (ESM, tipado, async)       |
| `tests/integration/database.test.ts`       | Transacciones, rollback, locking, conteo de queries               |
| `tests/integration/redis.test.ts`          | TTL, keyPrefix, cola de trabajos, invalidación                    |
| `tests/integration/m1-n-plus-one.test.ts`  | Las 301 vs 2 queries y que los datos sean idénticos               |
| `tests/integration/m2-concurrency.test.ts` | La carrera de concurrencia con transacciones reales               |
| `tests/integration/health.test.ts`         | El servidor HTTP real arrancando y respondiendo                   |

---

## 3. El benchmark: los números del proyecto

```bash
npm run bench
```

Salida verificada:

```
=== M1: N+1 Query Explosion ===
  Modo naive      :  301 queries  186.7 ms
  Modo optimizado :    2 queries  4.2 ms
  Reduccion       : 99.3% menos queries
  Speedup         : 44.83x
  Datos identicos : si
```

Y el gate de regresión (esto es lo que corre la CI):

```bash
npm run bench:check
```

```
[bench-check] OK: sin regresiones.
```

> **Para verlo fallar** (la mejor forma de entender qué hace): editá
> `benchmarks/baseline.json`, poné `optimized.queries` en `1` y corré
> `npm run bench:check`. Va a fallar con exit code 1 y el mensaje exacto.

---

## 4. El servidor HTTP

```bash
npm run dev
```

Levanta el servidor en `http://localhost:3000`. En otra terminal:

```bash
# Estado del servicio y de sus dependencias
curl http://localhost:3000/health

# Metricas en formato Prometheus
curl http://localhost:3000/metrics

# El modulo M1 en modo naive (301 queries)
curl "http://localhost:3000/api/v1/orders?mode=naive&limit=100"

# El modulo M1 en modo optimizado (2 queries)
curl "http://localhost:3000/api/v1/orders?mode=optimized&limit=100"

# La comparativa directa
curl "http://localhost:3000/api/v1/compare?limit=100"
```

Respuesta real de `/health`:

```json
{
  "status": "ok",
  "uptimeSeconds": 8,
  "checks": {
    "database": { "ok": true, "latencyMs": 2.36 },
    "redis": { "ok": true, "latencyMs": 7.16 }
  }
}
```

Respuesta real de `/api/v1/compare`:

```json
{
  "naive": { "queries": 301, "durationMs": 367.6 },
  "optimized": { "queries": 2, "durationMs": 8.2 },
  "queryReductionPercent": 99.34,
  "speedup": 45.03,
  "sameData": true
}
```

---

## 5. La carrera de concurrencia (M2)

Esta es la parte que conviene ver con tus propios ojos, porque es la que
produce el resultado más contundente del proyecto.

```bash
npm run test:integration -- tests/integration/m2-concurrency.test.ts
```

O el experimento directo, sin tests:

```bash
npx tsx -e "
import { createPool } from './src/infrastructure/persistence/database.js';
import { compareUnderConcurrency } from './src/modules/m2-concurrency/stock-reservation.js';

const pool = createPool({ maxConnections: 30 });

// Sin el CHECK, para poder observar el stock negativo.
await pool.query('ALTER TABLE inventory DROP CONSTRAINT IF EXISTS inventory_stock_non_negative');

for (const mode of ['naive', 'optimized'] as const) {
  const r = await compareUnderConcurrency(pool, mode, 1, 5, 20);
  console.log(mode.padEnd(10), '| exitos:', String(r.successes).padStart(3),
              '| stock final:', String(r.finalStock).padStart(4),
              '| correcto:', r.consistent ? 'si' : 'NO');
}

await pool.query('ALTER TABLE inventory ADD CONSTRAINT inventory_stock_non_negative CHECK (stock >= 0)');
await pool.query('UPDATE inventory SET stock = 0 WHERE stock < 0');
await pool.end();
"
```

Resultado verificado:

```
naive      | exitos:  20 | stock final:  -15 | correcto: NO
optimized  | exitos:   5 | stock final:    0 | correcto: si
```

**20 reservas venden 20 unidades de un stock de 5.** Se vende 4 veces más de
lo que existe. Ese es el bug que el módulo mide, con transacciones reales
compitiendo por la misma fila.

> El `CHECK (stock >= 0)` de la tabla es lo que impide que eso llegue a
> producción: convierte el stock negativo en un error de base de datos. Pero
> durante la medición **enmascara** el defecto, y por eso el experimento lo
> quita temporalmente.

---

## 6. La verificación de calidad

```bash
npm run typecheck    # tsc --noEmit, tipado estricto
npm run lint         # ESLint
npm run format:check # Prettier
npm run build        # compila a dist/
npm run openapi:validate
```

Estado verificado: **lint 0 errores / 0 warnings**, typecheck limpio, format
limpio, build correcto, OpenAPI con 4 paths y 7 schemas validados.

---

## 7. Docker

```bash
# Stack de datos
npm run db:up        # Postgres + Redis
npm run db:down      # parar (conserva volumenes)
npm run db:reset     # parar y borrar volumenes

# Imagen
docker build -t performance-lab .
docker run --rm -p 3000:3000 \
  -e DATABASE_URL=postgresql://app:app@host.docker.internal:5432/app_dev \
  -e REDIS_URL=redis://host.docker.internal:6379 \
  performance-lab
```

Para ver el contenedor funcionando:

```bash
docker ps --filter "name=perf-lab-test" --format "{{.Names}} | {{.Status}}"
# perf-lab-test | Up 8 seconds (healthy)

docker exec perf-lab-test node -e "fetch('http://localhost:3000/health').then(r=>r.json()).then(j=>console.log(JSON.stringify(j)))"
```

> **Con `npm run db:down` el stack para, pero los volúmenes quedan.** Para
> empezar de cero: `npm run db:reset` y después `npm run bootstrap`.

---

## 8. La CI

El workflow está en `.github/workflows/ci.yml` con 7 jobs:

```
lint-typecheck      → ESLint + tsc + Prettier
unit-tests          → vitest con cobertura
integration-tests   → Postgres y Redis reales como services del workflow
build-image         → docker build
e2e-smoke           → endpoints de salud
openapi-validate    → contrato + drift check
benchmark           → gate de regresión de benchmarks
```

El job `benchmark` es el que **falla si el número de queries sube** del
baseline versionado. Los otros jobs pasan aunque el repo esté roto; ese no.

**Para correr la CI localmente sin GitHub**, lo más cercano es:

```bash
npm run verify       # typecheck + lint + format + tests
npm run bench:check  # el gate de regresión
```

---

## 9. Recorrido de 5 minutos (el orden que recomiendo)

Si querés ver el proyecto completo en 5 minutos:

```bash
# 1. Arrancar todo
npm run bootstrap

# 2. Ver los números
npm run bench

# 3. Ver la concurrencia rota
npx tsx -e "<el snippet de la sección 5>"

# 4. Ver los tests
npm test

# 5. Ver el servidor
npm run dev
# y en otra terminal:
curl http://localhost:3000/health
curl "http://localhost:3000/api/v1/compare?limit=100"
```

---

## 10. Lo que todavía NO existe

Para saber qué esperar y qué no:

| Falta                             | Por qué importa                                               |
| :-------------------------------- | :------------------------------------------------------------ |
| **M3 (idempotencia de pagos)**    | El módulo que conecta con el sector S1 del wedge              |
| **M4 (workers asíncronos)**       | El ciclo HTTP no bloqueante                                   |
| **M5 (paginación cursor)**        | Offset vs cursor sobre datos reales                           |
| **Dashboard**                     | Es lo primero que ve un hiring manager, y es la §2.2 del plan |
| **`docker-compose` del servicio** | El compose actual solo levanta los datos, no la app           |
| **Publicación en GitHub**         | Pendiente de `gh auth login`                                  |

El plan completo está en `C:\proyectos\posicionamiento\plan_maestro_de_posicionamiento_y_proyectos_de_ingenier_a.md`,
y el estado de avance en `monitoreo_progreso.md`.
