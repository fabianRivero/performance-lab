# Performance Lab

> **Web Performance & Resiliency Benchmark Lab**
> Interactivo entorno de producción que demuestra, mide y compara anti-patrones comunes en aplicaciones web frente a sus soluciones idiomáticas de ingeniería.

> **Estado:** en construcción — Fase 1 del plan (Semanas 1-4).
> Documentación completa del diseño: caso de estudio en el portafolio.

---

## Qué demuestra este proyecto

Cinco anti-patrones reales, cada uno con su versión ingenua y su solución idiomática, medidos con el mismo harness:

| Módulo                           | Ingenuo                                                    | Solución                                               | Evidencia                                  |
| :------------------------------- | :--------------------------------------------------------- | :----------------------------------------------------- | :----------------------------------------- |
| **M1 — N+1 Query Explosion**     | Lazy loading de 100 entidades con relaciones → 201 queries | `JOIN` + `prefetch` + selección explícita → 2 queries  | Contador de queries por modo               |
| **M2 — Carrera de concurrencia** | `if (stock > 0)` en memoria, luego decremento              | `SELECT ... FOR UPDATE` o `UPDATE ... WHERE stock > 0` | Test de concurrencia real + `409 Conflict` |
| **M3 — Idempotencia**            | Procesamiento directo de pagos (duplica en reintento)      | Middleware con `Idempotency-Key` persistida            | Test de reintento sin duplicar cobro       |
| **M4 — Ciclo HTTP bloqueante**   | Generar PDF + enviar email en el hilo del request          | Redis + worker, retorno `202 Accepted`                 | Latencia de respuesta con job en curso     |
| **M5 — Paginación masiva**       | `OFFSET 450000 LIMIT 50`                                   | `WHERE id < :cursor ORDER BY id DESC LIMIT 50`         | `EXPLAIN ANALYZE` comparativo              |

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
# Requisito: Docker Desktop corriendo
make bootstrap     # levanta postgres + redis, aplica migraciones, corre seeds
make dev          # backend + frontend
make test         # suite completa
make bench        # benchmarks comparativos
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
```

---

## Documentación

- **Decisiones de arquitectura:** `docs/adr/`
- **Plan de observabilidad y SLOs:** `docs/observability.md`
- **Casos de estudio:** en el [portafolio](https://ejemplo.dev)

---

## Licencia

MIT
