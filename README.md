# Performance Lab

![coverage](badges/coverage.svg)
![tests](https://img.shields.io/badge/tests-89%20verdes-059669)
![modules](https://img.shields.io/badge/módulos-5-2563eb)
![node](https://img.shields.io/badge/node-22%20LTS-339933)
![license](https://img.shields.io/badge/license-MIT-64748b)

> **Web Performance & Resiliency Benchmark Lab**
> Interactivo entorno de producción que demuestra, mide y compara anti-patrones comunes en aplicaciones web frente a sus soluciones idiomáticas de ingeniería.

> **Estado:** Fase 1 en curso — módulo M1 completo y medido.
> Documentación completa del diseño: caso de estudio en el portafolio.

---

## Resultados medidos (M1)

Ejecutados contra PostgreSQL 17 real, con 100 pedidos × 2 items:

| Modo                                          | Consultas SQL | Duración | Speedup |
| :-------------------------------------------- | :-----------: | :------: | :-----: |
| **Naive** (lazy loading)                      |    **301**    | 367.6 ms |   1x    |
| **Optimizado** (`JOIN` + columnas explícitas) |     **2**     |  8.2 ms  | **45x** |

- **Reducción de consultas: 99.3%**
- **Datos idénticos entre modos: verificado** — un benchmark que compara datos distintos no mide nada.

Las cifras salen de `npm run bench` y se comparan contra `benchmarks/baseline.json` en cada run de CI.
Si el número de consultas sube, **la CI falla**.

### Resultados medidos (M2)

20 reservas concurrentes contra un stock de 5 unidades. 5 de 5 corridas
idénticas:

| Mecanismo                                     | Reservas exitosas | Stock final | ¿Correcto?                |
| :-------------------------------------------- | :---------------: | :---------: | :------------------------ |
| **Naive** (SELECT + UPDATE sueltos)           |      **20**       |   **-15**   | ❌ Vendió 4× lo que había |
| **Optimized** (`UPDATE ... WHERE stock >= n`) |         5         |      0      | ✅                        |
| **Row lock** (`SELECT ... FOR UPDATE`)        |         5         |      0      | ✅                        |

**El hallazgo que hace este módulo interesante:** la ventana de carrera **no** aparece si el
`SELECT` y el `UPDATE` están en la misma transacción, aunque no haya lock explícito. El `UPDATE`
toma un lock de fila, las demás transacciones esperan en la cola, y cuando lo adquieren el motor
**re-evalúa** el `UPDATE` sobre el stock actual.

El problema del modo ingenuo **no es el `UPDATE`**: es que la _decisión_ ("si el stock es mayor que
cero") se tomó con un valor viejo. La carrera se abre cuando el `SELECT` y el `UPDATE` son
statements separados, cada uno en su propia transacción implícita — que es exactamente como se
escribe el código de verdad, porque "para qué abrir transacción si es una sola operación".

**Sobre el `CHECK (stock >= 0)` de la tabla:** convierte el stock negativo en un error de base de datos
en vez de una corrupción silenciosa. Es la red de seguridad correcta en producción, pero
**enmascara** el defecto durante la medición. Por eso los tests que necesitan observar el stock
negativo lo quitan temporalmente, y por eso el modo optimizado se prueba **con y sin** el constraint:
no depende de la red de seguridad.

### Resultados medidos (M3)

10 webhooks concurrentes con la misma clave de idempotencia (el mismo pago,
reintentado 10 veces). 5 de 5 corridas idénticas:

| Mecanismo                                       | Cobros REALES | Respuestas al cliente |
| :---------------------------------------------- | :-----------: | :-------------------: |
| **Naive** (cobrar y después guardar)            |    **10**     |          10           |
| **Atómico** (reservar la clave antes de cobrar) |     **1**     |          10           |

El cliente mandó 10 webhooks del mismo pago. El modo ingenuo **cobró 10 veces**. El atómico
cobró una y respondió las 10 con el resultado original.

**Que los 10 respondan OK en ambos casos es lo que hace el cobro duplicado tan difícil de detectar:**
el cliente no ve ningún error. El duplicado aparece meses después, en un reclamo de cobro, cuando ya
no se puede saber cuándo pasó.

**La diferencia entre los dos mecanismos es una sola cosa:** en el ingenuo, entre cobrar y guardar hay una
ventana en la que un reintento no encuentra la clave y cobra otra vez. El modo atómico reserva la clave
con un `INSERT ... ON CONFLICT DO NOTHING` **antes** de cobrar: el motor de la base de datos decide
atómicamente quién la reserva, así que dos reintentos simultáneos no pueden cobrar los dos.

**Reusar una clave para una operación distinta** no es un reintento, es un error del cliente: el módulo
lo detecta por la huella del payload y responde **409**, sin cobrar. Y dos peticiones que solo difieren en
la caja de la moneda (`usd` vs `USD`) se normalizan y cuentan como la misma operación.

### Resultados medidos (M4)

10 peticiones simultáneas que generan un reporte de 150 ms:

| Modo                                            | Tiempo total | Por request | Respuestas |
| :---------------------------------------------- | -----------: | ----------: | ---------: |
| **Bloqueante** (trabajo en el hilo del request) |       151 ms |       15 ms |         10 |
| **Asíncrono** (encola y responde `202`)         |     **4 ms** |  **0.4 ms** |         10 |

**37.8 veces más rápido.** El motivo no es que el trabajo sea más rápido: es que el request **no
hace el trabajo**. Solo encola y devuelve un id. El trabajo real lo ejecuta el worker, en background.

Eso es lo que evita que el servicio se caiga: en Node el event loop es único, y con el modo bloqueante
10 peticiones concurrentes ocupan el proceso durante 150 ms **cada una**. Con el modo asíncrono, el proceso
libera el event loop en milisegundos.

El estado del trabajo es consultable (`GET /jobs/:id`), que es lo que hace que el `202` sea usable en vez
de una caja negra.

### Resultados medidos (M5)

Filas que la base de datos **recorre** para devolver 20 por página, sobre 1.000 pedidos:

| Páginas | Offset recorre | Cursor recorre |     Ratio |
| :-----: | -------------: | -------------: | --------: |
|    5    |            300 |            100 |        3x |
|   10    |          1.100 |            200 |      5.5x |
|   20    |          4.200 |            400 |     10.5x |
| **50**  |     **25.500** |      **1.000** | **25.5x** |

El ratio es `(n+1)/2`: **crece linealmente con la profundidad de la paginación**. A la página 100, el
motor de offset recorrería 50 veces más filas que el cursor para devolver las mismas 50.

El cursor tiene además una ventaja que no aparece en la tabla: es **estable ante inserciones
concurrentes**. El módulo lo demuestra con dos tests que lo dicen explicitamente — el cursor no repite
filas tras una inserción entre páginas, y el offset sí las repite.

```bash
npm run bench          # ejecuta el benchmark y escribe el baseline
npm run bench:check    # compara contra el baseline; falla si hay regresión
```

---

## Qué demuestra este proyecto

Cinco anti-patrones reales, cada uno con su versión ingenua y su solución idiomática, medidos con el mismo harness:

| Módulo                           | Ingenuo                                                                               | Solución                                                                      | Evidencia                                           |
| :------------------------------- | :------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------- | :-------------------------------------------------- |
| **M1 — N+1 Query Explosion**     | Lazy loading: 1 + 100 items + 200 productos → **301 queries**                         | `JOIN` + selección explícita de columnas → **2 queries**                      | **99.3%** menos queries, 45x de speedup             |
| **M2 — Carrera de concurrencia** | `SELECT` y `UPDATE` sueltos: la decisión usa stock viejo                              | `UPDATE ... WHERE stock >= n` (condicional atómico) o `SELECT ... FOR UPDATE` | **20 reservas venden 20 unidades de un stock de 5** |
| **M3 — Idempotencia de pagos**   | `SELECT` la clave, cobra, y recién guarda el resultado                                | Reserva atómica de la clave (`ON CONFLICT DO NOTHING`) antes de cobrar        | **10 webhooks concurrentes: 10 cobros reales vs 1** |
| **M4 — Ciclo HTTP bloqueante**   | Genera el reporte en el hilo del request: el cliente espera y el worker queda ocupado | Encola en Redis y responde `202 Accepted`; el worker lo procesa en background | **10 peticiones: 151ms vs 4ms (37.8x)**             |
| **M5 — Paginación masiva**       | `OFFSET 450000`: el motor recorre 450.000 filas para descartarlas                     | Cursor por índice: `WHERE id > cursor`, coste O(limit) en cualquier página    | **A 50 páginas: 25.500 filas vs 1.000 (25.5x)**     |

**Principio de construcción:** cada módulo se construye en dos pasos — primero la versión ingenua, después la optimizada. Sin la versión ingenua no hay benchmark, y sin benchmark el proyecto no cumple su propósito.

---

## Stack

- **Backend:** TypeScript · Node.js · Arquitectura por capas (Domain / Use Cases / Infrastructure)
- **Persistencia:** PostgreSQL (locks, constraints, índices, transacciones ACID) · Redis (caché, colas)
- **Frontend:** React · Tailwind CSS · Web Workers para simulación de tráfico concurrente
- **Tooling:** Docker · Vitest · Playwright · k6 · GitHub Actions

---

## Arranque

```bash
# Requisito: Docker Desktop corriendo y Node 22 LTS (el .nvmrc lo fija)
npm run bootstrap        # postgres + redis + migraciones + seed, en un comando
npm run dev             # servidor HTTP con los endpoints de benchmark
npm test                # suite unitaria
npm run test:integration # tests contra Postgres y Redis reales
npm run bench           # benchmarks comparativos
npm run bench:check     # verifica contra el baseline (lo que corre la CI)
npm run verify          # typecheck + lint + format + tests
```

### Endpoints

| Endpoint                                   | Qué hace                                                                              |
| :----------------------------------------- | :------------------------------------------------------------------------------------ |
| `GET /health`                              | Estado del servicio y de sus dependencias. Lo consume el `HEALTHCHECK` del Dockerfile |
| `GET /metrics`                             | Métricas del proceso en formato Prometheus                                            |
| `GET /api/v1/orders?mode=naive\|optimized` | Carga los pedidos con el modo elegido                                                 |
| `GET /api/v1/compare`                      | Ejecuta ambos modos y devuelve la comparativa                                         |

### Docker

```bash
docker compose up -d --wait    # stack de datos
docker build -t performance-lab .
docker run --rm -p 3000:3000 \
  -e DATABASE_URL=postgresql://app:app@host.docker.internal:5432/app_dev \
  -e REDIS_URL=redis://host.docker.internal:6379 \
  performance-lab
```

---

## Estructura

```
src/
  domain/           # entidades, value objects, invariantes (sin dependencias)
  use-cases/        # orquestación, casos de uso, puertos
  infrastructure/   # postgres, redis, http, workers
  modules/          # m1-n-plus-one/ m2-concurrency/ m3-idempotency/
                    # m4-async-workers/ m5-cursor-pagination/
  metrics/          # interceptor de p50/p95, queries por request, memoria
docs/
  adr/              # Architecture Decision Records
  observability.md  # SLOs, alertas, plan de observabilidad
benchmarks/
  baseline.json     # referencia contra la que la CI valida regresiones
scripts/
  bootstrap.ts      # arranque en un comando
  bench.ts          # ejecuta el benchmark y escribe el baseline
  bench-check.ts    # compara contra el baseline; falla si hay regresion
  validate-openapi.ts # valida el contrato y detecta drift con el codigo
openapi.yaml        # contrato de la API (OpenAPI 3.1)
Dockerfile          # build multi-stage, usuario sin privilegios, HEALTHCHECK
```

---

## Documentación

- **Decisiones de arquitectura:** `docs/adr/`
- **Plan de observabilidad y SLOs:** `docs/observability.md`
- **Casos de estudio:** en el [portafolio](https://ejemplo.dev)

---

## Licencia

MIT

---

## Como probarlo

La guia completa esta en **[COMO_PROBAR.md](COMO_PROBAR.md)**: como levantar el
stack en un comando, que tests existen, como ver los numeros del benchmark,
como arrancar el servidor y como reproducir la carrera de concurrencia.

```bash
npm run bootstrap   # stack + migraciones + seed
npm test            # 53 tests
npm run bench       # 301 -> 2 queries
```
