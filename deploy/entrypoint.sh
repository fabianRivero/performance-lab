#!/bin/sh
# Entrypoint de la API en el contenedor.
#
# Aplica las migraciones ANTES de arrancar el servidor. Sin esto, un
# despliegue nuevo arranca contra un esquema vacio y todos los endpoints que
# dependen de tablas fallan con errores confusos ("relation does not exist")
# en vez de un error claro de esquema.
#
# El script standalone se usa porque la imagen de produccion no tiene tsx
# (es una dependencia de desarrollo): las migraciones corren con el
# JavaScript compilado en dist/.

set -e

echo "[entrypoint] Aplicando migraciones..."
node dist/scripts/migrate-standalone.js

# El seed solo corre si la base esta vacia. En un despliegue con datos
# reales no se toca nada: es lo que hace seguro reiniciar el contenedor.
echo "[entrypoint] Verificando datos de demostracion..."
node dist/scripts/seed-standalone.js

echo "[entrypoint] Iniciando la API..."
exec node dist/src/main.js
