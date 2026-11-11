# ADR-0003: Idempotencia con reserva atomica antes de cobrar

- **Estado:** Aceptado
- **Fecha:** 2026-11-10
- **Decide:** El equipo del Performance Lab

## Contexto

Un proveedor de pagos envía un webhook de "pago realizado". La red falla a mitad de camino. El proveedor no sabe si llegó, así que reintenta.

Si el servidor cobra dos veces, el cliente recibió el importe duplicado. Y lo peor: **el cliente no ve ningún error**. Las dos respuestas son 200. El duplicado aparece meses después, en un reclamo, cuando ya no se puede saber cuándo pasó.

La primera implementación consultaba la clave, cobraba y recién después guardaba el resultado. Entre el cobro y el guardado hay una ventana: si el servidor se cae ahí, el reintento no encuentra la clave y cobra otra vez. Y el cobro ya quedó hecho, sin registro: el peor estado posible, porque ni siquiera se puede detectar mirando la base.

## Opciones consideradas

| Opción                                                             | A favor                                          | En contra                                                                                  |
| :----------------------------------------------------------------- | :----------------------------------------------- | :----------------------------------------------------------------------------------------- |
| Consultar, cobrar, después guardar (naive)                         | Simple                                           | Ventana fatal entre cobrar y guardar. Falla además con reintentos concurrentes             |
| Guardar el resultado primero, cobrar después                       | Cierra la ventana del crash                      | Deja un registro de un cobro que **no ocurrió**. Un registro falso es peor que uno ausente |
| **Reservar la clave atómicamente, cobrar, completar el resultado** | El motor decide quién gana. El que pierde espera | Queda una ventana residual entre reservar y completar                                      |
| Transacción distribuida con el proveedor                           | Correcta                                         | El proveedor no la soporta                                                                 |

## Decisión

**Reserva atómica de la clave antes de cobrar.**

```sql
INSERT INTO idempotency_records (key, fingerprint, created_at)
VALUES ($1, $2, now())
ON CONFLICT (key) DO NOTHING
RETURNING key
```

Si devuelve fila, la clave es nueva: se cobra. Si no devuelve, otro reintento está en curso y este espera su resultado.

La tabla tiene **columnas de resultado NULLABLES** a propósito. Una fila con `payment_id = NULL` significa "clave reservada, operación en curso". Si fueran `NOT NULL`, no se podría reservar antes de tener el resultado, que es justamente lo que hace que la reserva sea atómica.

El dominio (`decideIdempotency`) decide; el mecanismo decide cómo se guarda. Son capas distintas, y por eso el módulo puede comparar dos mecanismos sin duplicar la lógica de negocio.

## Consecuencias

| Positivas                                                                                                                               | Negativas / deuda asumida                                                                           |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| El cobro ocurre una sola vez. Verificado: 10 webhooks concurrentes con la misma clave producen 1 cobro real (atómico) contra 10 (naive) | Hay una ventana residual: si el proceso muere entre reservar y completar, el trabajo queda en curso |
| La reutilización de clave para otra operación es un conflicto (409) sin cobrar. No es un reintento: es un error del cliente             | El cliente que espera tiene que_dimensionar un timeout                                              |
| El estado "en curso" es representable con columnas NULLABLES                                                                            | La limpieza de registros huérfanos requiere un job aparte                                           |
| La huella del payload normaliza antes de comparar: `usd` y `USD` son la misma operación                                                 | —                                                                                                   |

## Alternativas descartadas

Guardar el resultado antes de cobrar era la alternativa más simple de cerrar la ventana del crash. Se descartó porque deja un registro de un cobro que no ocurrió, y el cliente vería un pago que nunca se procesó.

## Evidencia

- `tests/integration/m3-idempotency.test.ts` verifica que el modo atómico cobra una sola vez y que la reutilización de clave responde 409 sin cobrar.
- El test del modo naive documenta la ventana: 10 cobros reales con la misma clave.
