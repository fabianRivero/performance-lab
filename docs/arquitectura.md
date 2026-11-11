# Arquitectura del Performance Lab

Diagramas en Mermaid: versionables, revisables en un pull request y renderizables
en GitHub y en el portfolio sin herramientas adicionales.

---

## 1. Vista general de la pila

```mermaid
flowchart TB
    subgraph cliente["Cliente"]
        Browser["Navegador"]
    end

    subgraph borde["Borde: un solo origen público"]
        Nginx["nginx<br/>:8080<br/>assets + proxy"]
    end

    subgraph aplicacion["Aplicación"]
        API["API<br/>:3000<br/>módulos de benchmark"]
        Dashboard["Dashboard<br/>assets estáticos<br/>(sin Node en producción)"]
    end

    subgraph datos["Datos"]
        PG[("PostgreSQL 17<br/>inventario + idempotencia")]
        Redis[("Redis 7<br/>caché + colas")]
    end

    Browser -->|"GET /"| Nginx
    Nginx -->|"/api /health /metrics"| API
    Nginx -->|"/ (assets)"| Dashboard
    API --> PG
    API --> Redis

    style Nginx fill:#2563eb,color:#fff
    style PG fill:#334155,color:#fff
    style Redis fill:#334155,color:#fff
```

**Por qué un solo origen:** sin CORS, sin `Allowed Origins` que configurar y sin URLs que
recordar. Los headers de seguridad se aplican en nginx y alcanzan a todas las respuestas.

---

## 2. Flujo de datos de una medición (M1)

Este es el recorrido completo de una petición que produce un número del dashboard.

```mermaid
sequenceDiagram
    autonumber
    participant D as Dashboard
    participant N as nginx
    participant A as API
    participant C as InstrumentedPool
    participant P as PostgreSQL

    D->>N: GET /api/v1/benchmarks
    N->>A: proxy_pass (mismo origen)
    A->>C: pool.withQueryCount(callback)
    Note over C: Toma una foto del contador

    C->>P: SELECT pedidos + cliente
    C->>P: SELECT items (naive: 1 por item)
    C->>P: SELECT producto (naive: 1 por item)

    Note over C: El wrapper cuenta cada query<br/>y delega. No se puede olvidar.

    C-->>A: { result, queries }
    A->>A: Compara naive vs optimizado
    A-->>N: JSON con las métricas
    N-->>D: JSON
    D->>D: Dibuja la comparativa lado a lado
```

**El punto clave:** el conteo de queries lo hace el wrapper del driver, no una llamada
manual en cada sitio. Por eso el número no puede mentir.

---

## 3. Módulos y sus mecanismos

Cada módulo implementa el **mismo caso de uso** dos o tres veces, para que la diferencia
sea medible.

```mermaid
flowchart LR
    subgraph dominio["src/domain/ — puro, sin SQL"]
        D1["evaluateReservation()<br/>decide si la reserva es válida"]
        D2["decideIdempotency()<br/>execute / replay / conflict"]
    end

    subgraph m1["M1 — N+1 Query Explosion"]
        M1N["naive<br/>301 queries"]
        M1O["optimized<br/>2 queries"]
    end

    subgraph m2["M2 — Carrera de concurrencia"]
        M2N["naive<br/>check-then-act<br/>vende de más"]
        M2O["UPDATE condicional<br/>WHERE stock >= n"]
        M2L["FOR UPDATE<br/>serializa lectores"]
    end

    subgraph m3["M3 — Idempotencia"]
        M3N["naive<br/>cobra y después guarda"]
        M3A["reserva atómica<br/>antes de cobrar"]
    end

    M1N --> D1
    M1O --> D1
    M2N --> D1
    M2O --> D1
    M2L --> D1
    M3N --> D2
    M3A --> D2

    style dominio fill:#ecfdf5,stroke:#059669
    style M1N fill:#fef2f2,stroke:#dc2626
    style M2N fill:#fef2f2,stroke:#dc2626
    style M3N fill:#fef2f2,stroke:#dc2626
```

Los modos marcados en rojo son los que reproducen el defecto. No son "la versión mala":
son la línea base contra la que se mide la solución.

---

## 4. Capas del código

```mermaid
flowchart TB
    subgraph borde["Borde"]
        HTTP["main.ts<br/>HTTP, /health, /metrics"]
    end

    subgraph modulos["src/modules/"]
        Mod["Un módulo por anti-patrón<br/>m1..m5"]
    end

    subgraph dominio["src/domain/ — puro"]
        Inv["inventory<br/>reservationQuantity<br/>evaluateReservation"]
        Idem["payments<br/>idempotencyKey<br/>decideIdempotency"]
        Jobs["jobs<br/>ALLOWED_TRANSITIONS<br/>executeJob"]
    end

    subgraph infra["src/infrastructure/"]
        Persist["persistence<br/>database, migrate, seed"]
        Cache["cache<br/>redis"]
    end

    subgraph scripts["scripts/"]
        Boot["bootstrap"]
        Bench["bench / bench-check"]
        Mig["migrate-standalone"]
    end

    HTTP --> Mod
    Mod --> Inv & Idem & Jobs
    Mod --> Persist & Cache
    Scripts -.->|"solo CLI"| Persist

    style dominio fill:#ecfdf5,stroke:#059669,stroke-width:2px
```

**La regla:** `src/domain/` no importa `pg`, ni Redis, ni Node. Solo tipos y funciones
puras. Por eso el dominio se testea sin base de datos.

---

## 5. El pipeline de CI

```mermaid
flowchart LR
    Push["push / PR"] --> Lint["lint-typecheck<br/>ESLint + tsc + Prettier"]
    Push --> Unit["unit-tests<br/>+ cobertura"]
    Push --> Integ["integration-tests<br/>Postgres + Redis reales"]
    Push --> Image["docker-image<br/>build de la imagen"]
    Push --> OpenAPI["openapi-validate<br/>+ drift check"]
    Push --> Bench["benchmark<br/>gate de regresión"]

    Lint --> Smoke["stack-smoke<br/>4 servicios + proxy + headers"]
    Integ --> Smoke

    Bench --> Gate{"queries ≤ baseline?"}
    Gate -->|sí| OK(["verde"])
    Gate -->|no| Fail(["rojo: regresión"])

    style Bench fill:#fef3c7,stroke:#d97706
    style Fail fill:#fef2f2,stroke:#dc2626
```

El job `benchmark` es el único que puede hacer fallar el pipeline por una regresión de
rendimiento. Los demás verifican corrección.

---

## 6. Arranque del contenedor

```mermaid
flowchart TB
    Start(["docker compose up"]) --> Entrypoint["entrypoint.sh"]
    Entrypoint --> Wait["migrate-standalone<br/>espera a que la BD esté lista"]
    Wait --> Apply["aplica migraciones pendientes<br/>registra en _migrations"]
    Apply --> Check{"¿la base tiene pedidos?"}
    Check -->|no| Seed["seed-standalone<br/>100 pedidos, 200 items"]
    Check -->|sí| Skip["no siembra nada<br/>protege los datos reales"]
    Seed --> Up["node dist/src/main.js"]
    Skip --> Up
    Up --> Health["healthcheck<br/>GET /health"]

    style Check fill:#fef3c7,stroke:#d97706
    style Skip fill:#ecfdf5,stroke:#059669
```

El seed es **condicional** a propósito: corre en un despliegue nuevo y no toca un
despliegue con datos.
