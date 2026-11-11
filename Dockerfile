# Multi-stage build. La imagen final no contiene ni node_modules de
# desarrollo ni el codigo fuente: solo el compilado y las dependencias de
# produccion.

# --- Stage 1: build ---
FROM node:22-alpine AS builder

WORKDIR /app

# Primero los manifests: si solo cambian las dependencias, la capa de
# node_modules se reutiliza del cache.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts

RUN npm run build

# --- Stage 2: dependencies de produccion ---
FROM node:22-alpine AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- Stage 3: runtime ---
FROM node:22-alpine AS runtime

# dumb-init como PID 1: reenvia senales y hace que SIGTERM llegue al proceso
# Node, que es lo que permite un shutdown limpio en el orquestador.
RUN apk add --no-cache dumb-init

ENV NODE_ENV=production
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
# Las migraciones se ejecutan en el entrypoint: tienen que estar en la
# imagen para poder aplicarse en un despliegue nuevo.
COPY db/migrations ./db/migrations
COPY deploy/entrypoint.sh ./deploy/entrypoint.sh
COPY package.json ./

# El entrypoint se marca ejecutable. En Alpine no hay chmod con permisos
# heredados, asi que se hace de forma explicita.
RUN chmod +x ./deploy/entrypoint.sh

# Usuario sin privilegios: un contenedor que corre como root es un contenedor
# vulnerable si alguien logra ejecutar codigo dentro.
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["./deploy/entrypoint.sh"]
