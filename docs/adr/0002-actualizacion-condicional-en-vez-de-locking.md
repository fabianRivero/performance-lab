# ADR-0002: UPDATE condicional en vez de SELECT FOR UPDATE

- **Estado:** Aceptado
- **Fecha:** 2026-11-10
- **Decide:** El equipo del Performance Lab

## Contexto

El módulo M2 (carrera de concurrencia) necesita que la reserva de stock sea atómica. Dos clientes no pueden reservar la última unidad.

La solución clásica en PostgreSQL es `SELECT ... FOR UPDATE`: se bloquea la fila explícitamente y se lee un estado consistente.

Pero al implementarla y medirla apareció un detalle que no se había considerado: `FOR UPDATE` **bloquea la fila para todos**, incluyendo a los que solo quieren leerla. Para un producto popular (muchos clientes compitiendo por el mismo slot), esa serialización es más de la necesaria.

## Opciones consideradas

| Opción                                           | A favor                                                                  | En contra                                                                   |
| :----------------------------------------------- | :----------------------------------------------------------------------- | :-------------------------------------------------------------------------- |
| `SELECT ... FOR UPDATE` dentro de transacción    | Correcto y clásico. Bloquea la fila para lectores y escritores por igual | Serializa más de lo necesario en un hot product                             |
| **`UPDATE ... WHERE stock >= n` condicional**    | Atómico sin lectura previa. No bloquea lectores                          | El error se detecta por la ausencia de `RETURNING`, no por comparar números |
| Bloqueo pesimista de aplicación (tabla de locks) | Control total                                                            | Punto de falla adicional. Complica el despliegue                            |
| Nivel de aislamiento `SERIALIZABLE`              | Correcto                                                                 | Reintentos y abortos impredecibles. Más difícil de razonar                  |

## Decisión

**`UPDATE ... WHERE stock >= n` condicional.**

```sql
UPDATE inventory
   SET stock = stock - $1, version = version + 1
 WHERE product_id = $2 AND stock >= $1
RETURNING stock, version
```

Si la condición no se cumple, la fila no se actualiza y no hay `RETURNING`: la reserva se rechaza. **No hay ventana entre la lectura y la escritura porque no hay lectura.**

La variante `FOR UPDATE` se implementa igualmente y se mide, porque comparar las dos es parte del contenido del módulo: muestra el trade-off real con números en vez de afirmarlo.

## Consecuencias

| Positivas                                                                        | Negativas / deuda asumida                                                                                       |
| :------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- |
| Una sola operación de escritura. Menos round-trips y menos superficie de carrera | El error de stock insuficiente se detecta por "no hay fila actualizada", no por un SELECT que comparaba números |
| Los lectores no se bloquean. El hot product escala mejor                         | El `RETURNING` como señal de éxito requiere que el cliente lo compruebe explícitamente                          |
| Se elimina la clase entera de errores de check-then-act                          | —                                                                                                               |

## Alternativas descartadas

`FOR UPDATE` es la respuesta canónica y fue la primera implementación. Se descartó como mecanismo principal porque serializa más de lo necesario, pero se conserva como la variante contra la que comparar.

## Evidencia

- `tests/integration/m2-concurrency.test.ts` verifica que el modo optimizado nunca vende más de lo que hay con 100 intentos concurrentes contra 5 unidades.
- El modo naive, en el mismo test, demuestra la violación del invariante: 20 ventas sobre un stock de 5.
