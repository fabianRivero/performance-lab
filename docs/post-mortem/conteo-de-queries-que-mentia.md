# Post-mortem: el conteo de queries que mentía

- **Fecha:** 2026-11-10
- **Módulo afectado:** M1 (N+1 Query Explosion) y el endpoint `/api/v1/benchmarks`
- **Severidad:** Media — no rompía el producto, pero hacía que el dashboard mostrara
  un número falso, y ese número es la evidencia central del proyecto.
- **Estado:** Resuelto

---

## Resumen

El dashboard mostraba **307 queries** en modo naive cuando el valor real es **301**.
La diferencia (6) era ruido: la causa raíz era otra, y hacía que el número dependiera
del orden de ejecución.

---

## Qué pasó

Al construir el dashboard encontré que el conteo de queries del módulo M1 no era
estable. A veces daba 301, a veces 307, a veces 341.

La causa: el contador vivía **en el `Pool`**, que es un objeto compartido y por lo
tanto acumula desde su creación. El módulo M1tomaba una foto del contador antes y
después de su operación, lo cual es correcto **si no hay nada más corriendo**.

Pero el dashboard dispara **dos operaciones concurrentes**:

1. El doble montaje de `StrictMode` en desarrollo, que lanza la carga dos veces.
2. El auto-refresh de 15 segundos, que puede pisar una carga que todavía corre.

Con dos operaciones solapadas, cada una ve los queries de la otra. El resultado
dependía del orden de interleaving de las dos, y por eso el número variaba.

Lo grave no era la variación. Era la dirección: **el error siempre hacía que el modo
naive pareciera peor de lo que es**, o que el optimizado pareciera mejor. Un benchmark
que sesga a favor no es un benchmark: es un argumento.

---

## Por qué no se detectó antes

Los tests del módulo M1 pasaban siempre. El test verificaba `expect(metrics.queries).toBe(301)`,
y en un entorno de tests sin concurrencia, **301 era exactamente lo que salía**.

El bug necesitaba tres condiciones simultáneas:

1. Dos operaciones concurrentes.
2. Un contador compartido.
3. Un consumidor que mostrara el número.

Los tests de integración corren **en serie** a propósito (`fileParallelism: false`), así
que nunca se había dado la condición 1. El fallo solo apareció cuando un segundo
consumidor —el dashboard— hizo llamadas concurrentes al mismo backend.

---

## La resolución

El conteo pasó a ser **local a cada operación**, con un wrapper que cuenta y delega:

```typescript
const counting = {
  query: async <R extends QueryResultRow>(sql: string, values?: unknown[]) => {
    queries += 1;
    return pool.query<R>(sql, values);
  },
};
```

Dos propiedades que importan:

1. **No se puede olvidar contar.** Toda query de la operación pasa por el wrapper. Si
   alguien agrega una consulta nueva, el número sigue siendo correcto.
2. **Cada operación mide lo suyo.** Dos operaciones concurrentes no se contaminan.

El wrapper del pool se conserva para diagnóstico, pero ya no se usa para medir.

Documentado en [ADR-0001](../adr/0001-conteo-de-queries-en-el-driver.md).

---

## Verificación

- Dos llamadas concurrentes a `/api/v1/benchmarks` reportan **301 ambas**, no 341.
- Los 8 tests de M1 siguen en verde.
- El smoke test del stack levanta la API y el dashboard juntos y verifica que el
  número mostrado es el correcto.

---

## Lo que aprendí

**Un contador compartido es un contador que no significa nada cuando hay concurrencia.**
La regla general: _el estado que mide una operación debe vivir en la operación, no en
una dependencia compartida_. El `Pool` es una dependencia compartida; cualquier
métrica derivada de él es global por definición.

**La segunda lección es sobre los tests.** Los tests pasaban y el bug existía. La
razón: **faltaba la condición que dispara el defecto**. Los tests de integración
corrían en serie, así que nunca hubo concurrencia. El defecto se manifests en el
consumidor, no en el módulo.

La acción correctiva no fue "agregar un test más al módulo": fue **probable que el
smoke test del stack levante API y dashboard a la vez**, que es el escenario real
donde aparece. Ese job existe ahora por esta razón, no por buena voluntad.

**La tercera lección: el benchmark era el producto.** En un proyecto cuyo valor es
el número que muestra, un número que varía es un defecto de primer nivel, no una
molestia. Vale la pena revisar los sesgos de las métricas antes de medirlas.

---

## Acciones preventivas

| Acción                                              | Estado    | Dónde                                             |
| :-------------------------------------------------- | :-------- | :------------------------------------------------ |
| Conteo local por operación con wrapper              | Hecho     | `src/modules/m1-n-plus-one/orders-loader.ts`      |
| ADR que documenta la decisión                       | Hecho     | `docs/adr/0001-conteo-de-queries-en-el-driver.md` |
| Smoke test que levanta API + dashboard a la vez     | Hecho     | Job `stack-smoke` del CI                          |
| Test que fuerza concurrencia en el conteo           | Pendiente | —                                                 |
| Test AST que prohíba importar `pg` en `src/domain/` | Pendiente | —                                                 |

Las dos pendientes están en el backlog del plan. La segunda es la que aplica la misma
disciplina que usa el TFM en `backend/tienda/domain/`, y es lo que convertiría la
convención en garantía.
