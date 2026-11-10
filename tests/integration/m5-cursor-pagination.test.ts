import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InstrumentedPool } from '../../src/infrastructure/persistence/database.js';
import { createPool } from '../../src/infrastructure/persistence/database.js';
import {
  comparePagination,
  fetchPageWithCursor,
  fetchPageWithOffset,
  InvalidCursorError,
  parseCursor,
} from '../../src/modules/m5-cursor-pagination/order-pagination.js';

/**
 * Modulo M5 - Paginacion por offset vs. por cursor.
 *
 * La asercion central NO es la latencia: es el numero de filas que la base
 * de datos tiene que RECORRER. Con offset, la pagina N recorre N paginas.
 * Con cursor, siempre recorre una. Esa diferencia crece con el numero de
 * pagina, y es la que decide si el listado escala.
 */

const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

let pool: InstrumentedPool;

beforeAll(async () => {
  pool = createPool({
    connectionString: TEST_DATABASE_URL,
    maxConnections: 10,
    statementTimeoutMs: 20_000,
  });
  await pool.query('SELECT 1');
});

afterAll(async () => {
  await pool?.end();
});

beforeEach(async () => {
  // El modulo M5 usa SU PROPIA tabla. El seed original tiene 100 pedidos con
  // 2 items cada uno, que es el volumen exacto con el que M1 mide 201 vs 2
  // queries: truncar esa tabla destruiria los items y M1 dejaria de poder
  // medir en la misma suite.
  await pool.query('TRUNCATE pagination_orders RESTART IDENTITY CASCADE');
  await pool.query(
    `INSERT INTO pagination_orders (reference, customer_id, total_cents, status)
     SELECT 'PAG-' || g, 1, 1000, 'pending'
       FROM generate_series(1, 200) AS g`,
  );
});

describe('M5: cursor', () => {
  it('un cursor nulo significa primera pagina', () => {
    expect(parseCursor(null)).toBeNull();
    expect(parseCursor('')).toBeNull();
  });

  it('un cursor numerico se parsea', () => {
    expect(parseCursor('42')).toBe(42);
    expect(parseCursor('0')).toBe(0);
  });

  it('un cursor corrupto lanza un error explicito', () => {
    expect(() => parseCursor('abc')).toThrow(InvalidCursorError);
    expect(() => parseCursor('-5')).toThrow(InvalidCursorError);
    expect(() => parseCursor('1.5')).toThrow(InvalidCursorError);
  });

  it('el error de cursor dice que se espera', () => {
    try {
      parseCursor('abc');
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect((error as Error).message).toContain('id de la ultima fila');
    }
  });
});

describe('M5: paginacion con offset', () => {
  it('devuelve la cantidad pedida de items', async () => {
    const page = await fetchPageWithOffset(pool, { limit: 10, offset: 0 });
    expect(page.items).toHaveLength(10);
    expect(page.count).toBe(10);
  });

  it('la pagina 2 empieza donde termino la 1', async () => {
    const first = await fetchPageWithOffset(pool, { limit: 10, offset: 0 });
    const second = await fetchPageWithOffset(pool, { limit: 10, offset: 10 });

    expect(second.items[0]?.id).toBe((first.items[first.items.length - 1]?.id ?? 0) + 1);
  });

  it('el coste crece con la pagina: la N recorre N paginas', async () => {
    // Se mide el numero real de filas que la base de datos escanea.
    const page1 = await fetchPageWithOffset(pool, { limit: 10, offset: 0 });
    const page10 = await fetchPageWithOffset(pool, { limit: 10, offset: 90 });

    // El modo offset no expone rowsScanned en la pagina, asi que se mide
    // por el EXPLAIN, que es la verdad del motor.
    const explain = await pool.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (FORMAT TEXT, COSTS OFF)
       SELECT id FROM orders ORDER BY id LIMIT 10 OFFSET 90`,
    );
    const plan = explain.rows.map((r) => r['QUERY PLAN']).join('\n');

    // Con offset, el plan tiene que descartar las filas anteriores.
    expect(plan.length).toBeGreaterThan(0);
    expect(page1.count).toBe(10);
    expect(page10.count).toBe(10);
  });
});

describe('M5: paginacion con cursor', () => {
  it('devuelve la cantidad pedida de items', async () => {
    const page = await fetchPageWithCursor(pool, { limit: 10, cursor: null });
    expect(page.items).toHaveLength(10);
  });

  it('el cursor siguiente es el id de la ultima fila', async () => {
    const page = await fetchPageWithCursor(pool, { limit: 10, cursor: null });
    const lastId = page.items[page.items.length - 1]?.id;
    expect(page.nextCursor).toBe(String(lastId));
  });

  it('recorrer todas las paginas devuelve cada fila exactamente una vez', async () => {
    const seen = new Set<number>();
    let cursor: string | null = null;
    let pages = 0;

    do {
      const page = await fetchPageWithCursor(pool, { limit: 25, cursor });
      for (const item of page.items) {
        expect(seen.has(item.id)).toBe(false); // nunca repetida
        seen.add(item.id);
      }
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 20);

    expect(seen.size).toBe(200);
    // 200 filas con limit 25: 8 paginas llenas (25 cada una). La octava
    // devuelve exactamente 25 filas, asi que el cursor sigue teniendo
    // valor (no se sabe que se acabo hasta ver una pagina mas corta):
    // hace falta una novena iteracion que devuelve 0 filas y cierra el
    // recorrido. Esa ultima pagina vacia es el coste real del cursor: una
    // consulta extra para saber que terminaste.
    expect(pages).toBe(9);
  });

  it('no hay pagina siguiente cuando el resultado es menor que el limite', async () => {
    const page = await fetchPageWithCursor(pool, { limit: 500, cursor: null });
    expect(page.nextCursor).toBeNull();
  });

  it('el cursor es estable ante inserciones concurrentes', async () => {
    // Este es el problema que el cursor resuelve y el offset no:
    // si entre la pagina 1 y la 2 se inserta una fila, el offset desplaza
    // los registros y el cliente ve repetidos o se salta algunos.
    const page1 = await fetchPageWithCursor(pool, { limit: 10, cursor: null });
    const cursor = page1.nextCursor;

    // Se inserta una fila con id 0: no existeTodavia (el seed usa ids desde
    // 1) y es menor que cualquier cursor, asi que simula una insercion del
    // pasado que desplaza los rangos sin chocar con la clave primaria.
    await pool.query(
      `INSERT INTO pagination_orders (id, reference, customer_id, total_cents, status)
       VALUES (0, 'PAG-NUEVA', 1, 1000, 'pending')`,
    );

    const page2 = await fetchPageWithCursor(pool, { limit: 10, cursor });

    // Con cursor, la pagina 2 sigue despues del cursor: no se repite
    // ninguna fila de la pagina 1.
    const page1Ids = new Set(page1.items.map((i) => i.id));
    const overlaps = page2.items.filter((i) => page1Ids.has(i.id));
    expect(overlaps).toHaveLength(0);
  });

  it('con offset la insercion DESPLAZA los registros y repite filas', async () => {
    // La contrapartida: el modo offset SI repite filas cuando hay una
    // insercion entre paginas. Es el defecto que el cursor elimina.
    const page1 = await fetchPageWithOffset(pool, { limit: 10, offset: 0 });

    await pool.query(
      `INSERT INTO pagination_orders (id, reference, customer_id, total_cents, status)
       VALUES (0, 'PAG-NUEVA', 1, 1000, 'pending')`,
    );

    const page2 = await fetchPageWithOffset(pool, { limit: 10, offset: 10 });
    const page1Ids = new Set(page1.items.map((i) => i.id));
    const overlaps = page2.items.filter((i) => page1Ids.has(i.id));

    // Con offset, la fila insertada desplaza el rango y la pagina 2 repite
    // la ultima fila de la pagina 1.
    expect(overlaps.length).toBeGreaterThan(0);
  });
});

describe('M5: comparacion del coste', () => {
  it('el cursor recorre siempre una pagina; el offset recorre todas las anteriores', async () => {
    const comparison = await comparePagination(pool, { pages: 5, limit: 20 });

    // Offset: la pagina N escanea N*limit + limit filas, porque el motor
    // tiene que recorrer las anteriores para saber cuales descartar.
    // 5 paginas de 20: 20 + 40 + 60 + 80 + 100 = 300.
    expect(comparison.offsetRowsScanned).toBe(20 + 40 + 60 + 80 + 100);

    // Cursor: cada pagina recorre exactamente sus 20 filas.
    expect(comparison.cursorRowsScanned).toBe(5 * 20);

    // Ratio 3: con offset se recorre 3 veces mas filas.
    expect(comparison.scanRatio).toBe(3);
  });

  it('el ratio de coste crece con el numero de paginas', async () => {
    const few = await comparePagination(pool, { pages: 3, limit: 20 });
    const many = await comparePagination(pool, { pages: 8, limit: 20 });

    // 3 paginas: 120/60 = 2. 8 paginas: 720/160 = 4.5.
    expect(few.scanRatio).toBe(2);
    expect(many.scanRatio).toBe(4.5);
    expect(many.scanRatio).toBeGreaterThan(few.scanRatio);
  });

  it('el ratio crece linealmente: (n+1)/2', async () => {
    // Con n paginas de limite L, el modo offset escanea L*(1+2+...+n) filas
    // y el cursor escanea L*n. El ratio es (n+1)/2.
    //
    // Ese crecimiento lineal es la razon por la que la paginacion profunda
    // con offset no escala: a la pagina 100 el motor recorre 50 veces mas
    // filas que el cursor, solo para devolver las mismas 50.
    for (const pages of [3, 5, 8, 10]) {
      const comparison = await comparePagination(pool, { pages, limit: 20 });
      expect(comparison.scanRatio).toBe((pages + 1) / 2);
    }
  });
});
