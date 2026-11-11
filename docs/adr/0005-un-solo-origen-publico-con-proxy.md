# ADR-0005: Un solo origen publico detras de un proxy inverso

- **Estado:** Aceptado
- **Fecha:** 2026-11-11
- **Decide:** El equipo del Performance Lab

## Contexto

El Performance Lab tiene dos piezas: la API (los módulos de benchmark) y el dashboard (la comparativa visual). La API corre en el puerto 3000 y el dashboard, en el 5173.

Con dos servidores publicados, el navegador hace peticiones a dos orígenes distintos. Eso significa CORS, una URL que hay que configurar en dos lugares, y la posibilidad de que alguien olvide hacerlo y el dashboard no funcione en el despliegue.

Además, el dashboard necesita los headers de seguridad (CSP, X-Frame-Options, etc.) y aplicarlos en el servidor de desarrollo y en el de producción duplica el trabajo y garantiza que se sincronicen mal.

## Opciones consideradas

| Opción                                                | A favor                                                    | En contra                                                                                                  |
| :---------------------------------------------------- | :--------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| Dos servicios con puertos públicos                    | Simple de montar                                           | Implica CORS, dos URLs y headers duplicados                                                                |
| Un solo servicio que sirve dashboard y API            | Un origen, sin CORS                                        | Mezcla dos responsabilidades en un proceso                                                                 |
| **Nginx como proxy inverso delante de los dos**       | Un origen público, CORS innecesario, headers centralizados | Una pieza más que operar                                                                                   |
| Servidor de aplicación que sirve los assets estáticos | Sin pieza extra                                            | Obliga al framework a servir archivos estáticos bien, que no es lo que hace bien un servidor HTTP dedicado |

## Decisión

**Nginx como proxy inverso delante de los dos servicios.**

- `/api`, `/health` y `/metrics` van a la API.
- Todo lo demás es el dashboard.

Consecuencias prácticas:

1. **La API no publica puertos.** Solo es accesible a través del proxy. Un puerto abierto sería una vía para saltarse los headers de seguridad.
2. **Los headers se aplican en un solo lugar**, con un snippet aparte (`deploy/security-headers.conf`) que se incluye explícitamente en cada `location` que define headers propios. En nginx, `add_header` se hereda desde el padre **solo si el hijo no define ninguno**: un `location` con su propio `Cache-Control` perdería toda la herencia. Este detalle se descubrió porque los headers llegaban a la API pero no al dashboard.
3. **El dashboard se sirve como assets estáticos**, sin Node en producción. Su imagen es nginx con el `dist/` de Vite.

El costo es una pieza más que operar (nginx). El beneficio es que el problema del CORS y de los headers duplicados no existe, y el smoke test de la CI valida el conjunto entero.

## Consecuencias

| Positivas                                                                                   | Negativas / deuda asumida                                                                                                                                              |
| :------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Un solo origen público. Sin CORS, sin Allowed Origins que configurar, sin URLs que recordar | Una pieza más que operar: nginx                                                                                                                                        |
| Los headers se aplican en todas las rutas, incluidos los assets y las respuestas de error   | El `listen [::]:80` es obligatorio: en Alpine `localhost` resuelve a `::1` y nginx solo escuchaba en IPv4, lo que hacía fallar el healthcheck con "connection refused" |
| La API no es accesible desde el host, solo por el proxy                                     | El compose del stack y el de desarrollo son archivos distintos: el primero publica un puerto, el segundo ninguno                                                       |
| El smoke test de la CI valida el conjunto, que es donde suelen aparecer los problemas       | —                                                                                                                                                                      |

## Alternativas descartadas

Servir los assets estáticos desde el propio servidor de la API habría evitado la pieza extra, pero obliga a que el framework de la API sepa servir archivos estáticos correctamente (cache-control, content-type correcto, rangos), y eso no es lo que hace bien un servidor HTTP dedicado.

## Evidencia

- El job `stack-smoke` de la CI levanta los cuatro servicios y verifica que el dashboard responde, que la API responde a través del proxy y que los headers de seguridad están presentes.
- Verificado manualmente: los cinco headers llegan al dashboard, a la API y a los assets, con la aplicación funcionando y cero errores de consola.
