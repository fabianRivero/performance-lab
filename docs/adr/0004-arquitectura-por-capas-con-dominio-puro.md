# ADR-0004: Dominio puro separado de los mecanismos de persistencia

- **Estado:** Aceptado
- **Fecha:** 2026-11-10
- **Decide:** El equipo del Performance Lab

## Contexto

Cada módulo del benchmark tiene dos o tres mecanismos distintos para resolver el mismo problema:

- M1: naive y optimizado
- M2: naive, UPDATE condicional y FOR UPDATE
- M3: naive y reserva atómica

Si cada mecanismo decidiera por su cuenta, el benchmark compararía cosas distintas y el resultado no significaría nada. Además, cada test tendría que reimplementar la lógica de negocio, y un fallo en una copia pasaría desapercibido en la otra.

## Opciones consideradas

| Opción                                                   | A favor                                                              | En contra                                                |
| :------------------------------------------------------- | :------------------------------------------------------------------- | :------------------------------------------------------- |
| Cada módulo con su propia lógica                         | Menos archivos                                                       | La comparación deja de ser válida y la lógica se duplica |
| **Dominio puro compartido + mecanismos intercambiables** | La equivalencia entre mecanismos queda garantizada por la estructura | Más archivos al principio                                |
| Framework de dominio con interfaces                      | Abstracción explícita                                                | Más ceremonia y abstracción previa a necesitarla         |

## Decisión

**Dominio puro compartido, con los mecanismos como implementaciones intercambiables.**

`src/domain/` no importa `pg`, ni Redis, ni Node. Solo tipos y funciones puras. Cada módulo consume el dominio y expone uno o más mecanismos.

La consecuencia práctica: el test de equivalencia de M2 compara `reserveStockNaive` contra `reserveStockOptimized` y afirma que **producen el mismo resultado lógico**, porque la decisión sale de la misma función.

Es la misma disciplina que aplica el TFM en `backend/tienda/domain/`, con un test AST que garantiza que el paquete no importa Django. La diferencia es que aquí el límite se mantiene por convención y por revisión, no por un test automático que todavía no existe.

## Consecuencias

| Positivas                                                                                                            | Negativas / deuda asumida                                                                   |
| :------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------ |
| Las comparaciones son válidas por construcción: dos mecanismos con el mismo dominio tienen el mismo resultado lógico | Cada módulo tiene su propio wrapper de conteo. La abstracción común todavía no se justifica |
| El dominio se testea sin infraestructura: rápido y determinista                                                      | Nada impide que alguien importe `pg` en `src/domain/`. Un test AST lo detectaría            |
| La lógica de negocio se lee sin conocer SQL                                                                          | —                                                                                           |

## Alternativas descartadas

Un framework de dominio con interfaces y un repositorio abstracto parecía más limpio, pero con cinco módulos y tres mecanismos por módulo, la abstracción habría sido mayor que el problema. La regla es no abstraer hasta que el segundo caso real aparezca, y aquí ya aparece: la duplicación del wrapper de conteo.

## Evidencia

- `tests/unit/domain/inventory.test.ts` ejercita el dominio sin tocar la base de datos.
- `tests/integration/m2-concurrency.test.ts` compara los tres mecanismos y verifica que producen el mismo resultado lógico.
