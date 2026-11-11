# ADR-0001: Contar las queries interceptando el driver, no a mano

- **Estado:** Aceptado
- **Fecha:** 2026-11-10
- **Decide:** El equipo del Performance Lab

## Contexto

El Performance Lab mide la diferencia entre el modo naive y el optimizado del módulo M1. La métrica central es **cuántas consultas SQL se ejecutan**, no solo la latencia.

La primera implementación contaba las queries a mano: cada call site hacía `counter.increment()` justo antes de su consulta.

Funcionaba, pero tiene un fallo silencioso: si alguien agrega una consulta nueva y olvida el `increment()`, el benchmark reporta **menos** queries de las que se ejecutaron. Y el modo que miente es siempre el mismo: el que parece mejor. Un benchmark que miente a favor es peor que no tener benchmark.

## Opciones consideradas

| Opción                                                 | A favor                                           | En contra                                                                                             |
| :----------------------------------------------------- | :------------------------------------------------ | :---------------------------------------------------------------------------------------------------- |
| Contar a mano con `increment()` en cada call site      | Simple de leer                                    | Depende de la memoria de quien escribe. El fallo es silencioso y sesga a favor                        |
| `pg_stat_statements`                                   | Da el conteo real del servidor                    | Requiere `shared_preload_libraries`, no disponible en todos los entornos. No sirve en el modo aislado |
| Interceptar `Pool.prototype.query` con contador global | No se puede olvidar                               | El contador es global desde la creación del pool: dos operaciones concurrentes mezclan sus conteos    |
| **Wrapper local por operación que cuenta y delega**    | No se puede olvidar y cada operación mide lo suyo | Una línea de boilerplate por operación                                                                |

## Decisión

**Wrapper local por operación.**

```typescript
const counting = {
  query: async <R extends QueryResultRow>(sql: string, values?: unknown[]) => {
    queries += 1;
    return pool.query<R>(sql, values);
  },
};
```

Toda query de la operación pasa por el wrapper, así que **agregar una consulta nueva no puede romper el conteo**. El contador es local a la operación, no al pool, para que dos operaciones concurrentes no se contaminen.

El wrapper cuenta y delega: no hay dos caminos posibles, el conteo y la ejecución van juntos.

Se descartó interceptar el prototipo de `Pool` por una razón técnica: `pg` declara **tres sobrecargas** de `query` (Submittable, array y QueryResultRow) y replicarlas en una subclase obliga a castear los tipos, lo que debilitaría el tipado de toda la cadena.

## Consecuencias

| Positivas                                                                                            | Negativas / deuda asumida                                                      |
| :--------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| El número de queries no puede mentir. Un error futuro no produce un benchmark falsificado            | Una línea de boilerplate por operación. Aceptable: son cinco módulos           |
| Correcto bajo concurrencia. Verificado: dos llamadas concurrentes reportan 301 queries ambas, no 341 | El pool conserva su contador global para diagnóstico, que no se usa para medir |
| La métrica del módulo es defendible en una entrevista                                                | —                                                                              |

## Alternativas descartadas

Contar a mano era la opción más simple y la primera implementación. Se descartó porque el modo de fallo (reportar menos queries de las reales) sesga exactamente en la dirección que hace parecer mejor al código que se quiere demostrar.

## Evidencia

- `tests/integration/m1-n-plus-one.test.ts` verifica 301 queries en modo naive y 2 en modo optimizado.
- El caso de concurrencia se verificó con dos llamadas concurrentes a `/api/v1/benchmarks`.
