# Deploy del Performance Lab

Cómo llevar el stack a producción. Todo lo de acá está verificado localmente: el
stack levanta, los cuatro servicios quedan healthy y el dashboard responde a
través del proxy.

---

## La arquitectura en una línea

```
Internet ──► nginx (dashboard + proxy) ──► API ──► PostgreSQL
                :8080                       └────► Redis
```

Un solo origen público. El dashboard (assets estáticos) y la API (lógica de
benchmark) comparten dominio, así que no hay CORS ni URLs que recordar.

---

## Los cuatro servicios

| Servicio    | Imagen                      | Puerto público | Función                           |
| :---------- | :-------------------------- | :------------- | :-------------------------------- |
| `dashboard` | `performance-lab-dashboard` | **8080**       | Assets estáticos + proxy a la API |
| `api`       | `performance-lab-api`       | ninguno        | Los módulos de benchmark          |
| `postgres`  | `postgres:17-alpine`        | ninguno        | Los datos                         |
| `redis`     | `redis:7-alpine`            | ninguno        | Caché y colas                     |

**Solo el dashboard publica puertos.** La API es accesible únicamente a través
del proxy: un puerto abierto sería una vía para saltarse los headers de
seguridad.

---

## Puesta en marcha

### Desarrollo (datos locales + Vite)

```bash
# En performance-lab/
docker compose up -d --wait     # postgres + redis
npm run migrate
npm run seed
npm run dev                     # API en :3000

# En performance-lab-dashboard/
npm install
npm run dev                     # dashboard en :5173 con proxy a :3000
```

### Stack completo (todo en Docker)

```bash
cd performance-lab
docker compose -f docker-compose.stack.yml up -d --build
```

Resulta en `http://localhost:8080`.

### Comandos del stack

```bash
npm run stack:up      # levantar con build
npm run stack:ps      # estado y health
npm run stack:logs    # logs en vivo
npm run stack:down    # detener (conserva los volúmenes)
npm run stack:reset   # detener y borrar los datos
```

---

## Por qué el entrypoint aplica migraciones

Un despliegue nuevo arranca contra un esquema vacío. Sin migraciones, los
endpoints fallan con errores confusos (`relation "orders" does not exist`) en
vez de un error claro de esquema.

El entrypoint (`deploy/entrypoint.sh`) aplica las migraciones y recién ahí
arranca el servidor. Como falla de forma no-capturable (`set -e`), una
migración rota **detiene el arranque** en vez de dejar la API sirviendo 500s.

Las migraciones corren con `dist/scripts/migrate-standalone.js`, no con
`npm run migrate`: el script de npm usa `tsx`, que es una dependencia de
**desarrollo** y no existe en la imagen de producción.

---

## Seguridad

### Headers

Los aplica nginx, no la aplicación, para que alcancen a **todas** las respuestas
(incluidas las de error y los assets):

| Header                    | Valor                                        |
| :------------------------ | :------------------------------------------- |
| `X-Content-Type-Options`  | `nosniff`                                    |
| `X-Frame-Options`         | `DENY`                                       |
| `Referrer-Policy`         | `strict-origin-when-cross-origin`            |
| `Permissions-Policy`      | `geolocation=(), microphone=(), camera=()`   |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; ...` |

### Por qué los headers están en un archivo aparte

En nginx, `add_header` se **hereda** desde el bloque padre solo si el hijo no
define ninguno propio. En cuanto un `location` define su propio `add_header`
(como el `Cache-Control` de los assets), se pierde **toda** la herencia.

Por eso están en `deploy/security-headers.conf` y se incluyen explícitamente
en el `server` y en cada `location` que define headers propios.

### La CSP y `unsafe-inline`

La CSP usa `style-src 'self' 'unsafe-inline'` pero **no** `script-src 'unsafe-inline'`.
React inyecta estilos inline al renderizar, así que `unsafe-inline` es
necesario para los estilos — y no importa para los scripts, que es donde sí
importaría.

---

## Variables de entorno

| Variable                                              | Por defecto                                  | Para qué                     |
| :---------------------------------------------------- | :------------------------------------------- | :--------------------------- |
| `PERF_LAB_PORT`                                       | `8080`                                       | Puerto público del dashboard |
| `DATABASE_URL`                                        | `postgresql://app:app@postgres:5432/app_dev` | Conexión a Postgres          |
| `REDIS_URL`                                           | `redis://redis:6379`                         | Conexión a Redis             |
| `REDIS_PREFIX`                                        | `perf-lab:`                                  | Prefijo de claves en Redis   |
| `DB_POOL_MAX`                                         | `20`                                         | Tamaño máximo del pool       |
| `DB_STATEMENT_TIMEOUT_MS`                             | `20000`                                      | Timeout de statements        |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `app` / `app` / `app_dev`                    | Credenciales de Postgres     |

> **En producción, `POSTGRES_PASSWORD` tiene que cambiar.** El valor por defecto
> está solo para desarrollo local.

---

## Despliegue en un servidor

```bash
git clone https://github.com/fabianarj467/performance-lab.git
cd performance-lab
git clone https://github.com/fabianarj467/performance-lab-dashboard.git ../performance-lab-dashboard

echo "PERF_LAB_PORT=80" > .env
echo "POSTGRES_PASSWORD=<secreto>" >> .env

docker compose -f docker-compose.stack.yml up -d --build
```

El compose construye la imagen del dashboard desde `../performance-lab-dashboard`,
así que los dos repos tienen que estar uno al lado del otro en el servidor.

### Detrás de un proxy inverso (nginx, Caddy, Traefik)

```nginx
server {
    listen 443 ssl;
    server_name lab.ejemplo.com;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Agregá `upgrade-insecure-requests` a la CSP cuando el sitio use TLS.

---

## Despliegue en una plataforma de contenedores

El stack es un `compose`, así que en cualquier plataforma con soporte para
Docker Compose funciona directamente. Lo que hay que ajustar:

- **Los volúmenes**: `postgres-data` y `redis-data` deben ser persistentes.
- **Los secretos**: `POSTGRES_PASSWORD` desde el gestor de secretos de la
  plataforma, no desde un archivo.
- **El puerto**: casi ninguna plataforma publica puertos directamente; se accede
  por el proxy interno.
- **Los healthchecks**: ya están definidos, así que la plataforma los usa para
  enrutar tráfico solo al dashboard sano.

---

## Monitoreo

| Endpoint                 | Qué da                                                         |
| :----------------------- | :------------------------------------------------------------- |
| `GET /health`            | Estado del servicio y de cada dependencia con su latencia      |
| `GET /metrics`           | Contadores en formato Prometheus                               |
| `GET /health` (vía 8080) | Lo mismo, a través del proxy: incluye los headers de seguridad |

---

## Qué hacer si algo falla

| Síntoma                            | Causa probable                                     | Diagnóstico                                                                |
| :--------------------------------- | :------------------------------------------------- | :------------------------------------------------------------------------- |
| El dashboard queda `unhealthy`     | nginx no resuelve `localhost` a IPv4               | `docker exec <dashboard> wget -q -O - http://127.0.0.1/health`             |
| La API da 500 al arrancar          | Migración fallida                                  | `docker compose logs api` — el entrypoint muestra el error de la migración |
| Los tests de integración se saltan | El stack de producción ocupa los puertos 5432/6379 | `docker compose -f docker-compose.stack.yml down`                          |
| El dashboard carga pero sin datos  | La API no responde                                 | `curl http://localhost:8080/health`                                        |

---

## Verificación tras el deploy

```bash
curl -fsS http://localhost:8080/health
curl -fsSI http://localhost:8080/ | grep -i content-security-policy
docker compose -f docker-compose.stack.yml ps
```

Las tres tienen que responder bien. La tercera, con los cuatro servicios en
`healthy`.
