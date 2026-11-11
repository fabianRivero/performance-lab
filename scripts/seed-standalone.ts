import { Pool } from 'pg';

/**
 * Siembra la base de datos SOLO si esta vacia.
 *
 * POR QUE NO SE SIEMBRA SIEMPRE
 * ------------------------------
 * El seed borra y recarga orders, order_items, products, customers e
 * inventory. Si corriera en cada arranque del contenedor, un despliegue
 * con datos reales perderia todo en cada reinicio.
 *
 * Por eso comprueba primero. En un despliegue nuevo (base vacia) siembra;
 * en uno existente (base con datos) no toca nada. Es idempotente y
 * seguro de ejecutar en el entrypoint.
 *
 * Lo mismo aplica al caso intermedio: la base existe pero le faltan
 * datos de demostracion (por ejemplo, un entorno de staging recien
 * migrado). La comprobacion de "tiene pedidos" cubre ambos casos.
 */

const DATABASE_URL = process.env['DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

async function isSeeded(pool: Pool): Promise<boolean> {
  const result = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM orders');
  return Number(result.rows[0]?.count ?? 0) > 0;
}

/**
 * Siembra la base. Reutiliza el seed del modulo de infraestructura.
 *
 * El seed de desarrollo usa tsx, que no existe en la imagen de
 * produccion. Esta version es la misma logica en JavaScript plano.
 */
async function seed(pool: Pool): Promise<void> {
  console.log('[seed] Cargando datos de demostracion...');

  await pool.query(
    'TRUNCATE order_items, orders, inventory, products, customers RESTART IDENTITY CASCADE',
  );

  // Clientes
  const CUSTOMERS = 20;
  for (let i = 1; i <= CUSTOMERS; i += 1) {
    await pool.query('INSERT INTO customers (id, name, email) VALUES ($1, $2, $3)', [
      i,
      `Customer ${i}`,
      `customer${i}@example.test`,
    ]);
  }
  await pool.query('SELECT setval($1, $2)', ['customers_id_seq', CUSTOMERS]);

  // Productos con su inventario
  const PRODUCTS = 50;
  for (let i = 1; i <= PRODUCTS; i += 1) {
    await pool.query('INSERT INTO products (id, sku, name, price_cents) VALUES ($1, $2, $3, $4)', [
      i,
      `SKU-${String(i).padStart(4, '0')}`,
      `Product ${i}`,
      1000 + i * 100,
    ]);
    await pool.query('INSERT INTO inventory (product_id, stock, version) VALUES ($1, $2, 0)', [
      i,
      100,
    ]);
  }
  await pool.query('SELECT setval($1, $2)', ['products_id_seq', PRODUCTS]);

  // Pedidos: 100 con 2 items cada uno. Es el volumen exacto que necesita el
  // modulo M1 para medir 301 queries contra 2.
  const ORDERS = 100;
  const ITEMS_PER_ORDER = 2;
  let itemId = 1;

  for (let i = 1; i <= ORDERS; i += 1) {
    const customerId = ((i - 1) % CUSTOMERS) + 1;
    await pool.query(
      'INSERT INTO orders (id, reference, customer_id, total_cents, status) VALUES ($1, $2, $3, $4, $5)',
      [i, `ORD-${String(i).padStart(5, '0')}`, customerId, 1000 * ITEMS_PER_ORDER, 'pending'],
    );

    for (let j = 0; j < ITEMS_PER_ORDER; j += 1) {
      const productId = ((i * 3 + j * 7) % PRODUCTS) + 1;
      await pool.query(
        'INSERT INTO order_items (id, order_id, product_id, quantity, unit_cents) VALUES ($1, $2, $3, $4, $5)',
        [itemId, i, productId, 1, 1000],
      );
      itemId += 1;
    }
  }
  await pool.query('SELECT setval($1, $2)', ['orders_id_seq', ORDERS]);
  await pool.query('SELECT setval($1, $2)', ['order_items_id_seq', itemId - 1]);

  const counts = await pool.query<{ orders: string; items: string }>(`
    SELECT (SELECT count(*) FROM orders)::text AS orders,
           (SELECT count(*) FROM order_items)::text AS items
  `);
  console.log(`[seed] Listo: ${counts.rows[0]?.orders} pedidos, ${counts.rows[0]?.items} items.`);
}

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 5, statement_timeout: 30_000 });

  try {
    if (await isSeeded(pool)) {
      console.log('[seed] La base ya tiene datos: no se siembra nada.');
      return;
    }

    await seed(pool);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('[seed] Error:', (error as Error).message);
  process.exit(1);
});
