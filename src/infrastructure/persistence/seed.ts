import { isMainModule } from './migrate.js';
import { createPool, type InstrumentedPool } from './database.js';

/**
 * Seed determinista.
 *
 * El benchmark N+1 necesita EXACTAMENTE 100 pedidos con relaciones, porque
 * la comparacion naive/optimizada se define sobre ese volumen (201 queries
 * vs 2). Un seed aleatorio haria el benchmark irreproducible.
 *
 * Determinismo: los datos se generan con una formula fija, sin Math.random().
 * Reejecutar el seed produce el mismo estado.
 */

const ORDER_COUNT = 100;
const ITEMS_PER_ORDER = 2; // 100 pedidos x 2 items = 200 items + 1 query de pedidos = 201
const CUSTOMER_COUNT = 20;
const PRODUCT_COUNT = 50;

export async function seed(pool: InstrumentedPool): Promise<void> {
  console.log('[seed] Limpiando datos previos...');
  await pool.query(
    'TRUNCATE order_items, orders, inventory, products, customers RESTART IDENTITY CASCADE',
  );

  console.log('[seed] Insertando clientes...');
  for (let i = 1; i <= CUSTOMER_COUNT; i += 1) {
    await pool.query('INSERT INTO customers (id, name, email) VALUES ($1, $2, $3)', [
      i,
      `Customer ${i}`,
      `customer${i}@example.test`,
    ]);
  }
  await pool.query("SELECT setval('customers_id_seq', $1)", [CUSTOMER_COUNT]);

  console.log('[seed] Insertando productos...');
  for (let i = 1; i <= PRODUCT_COUNT; i += 1) {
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
  await pool.query("SELECT setval('products_id_seq', $1)", [PRODUCT_COUNT]);

  console.log(`[seed] Insertando ${ORDER_COUNT} pedidos con ${ITEMS_PER_ORDER} items cada uno...`);
  let itemId = 1;
  for (let i = 1; i <= ORDER_COUNT; i += 1) {
    const customerId = ((i - 1) % CUSTOMER_COUNT) + 1;
    const total = 1000 * ITEMS_PER_ORDER;
    await pool.query(
      'INSERT INTO orders (id, reference, customer_id, total_cents, status) VALUES ($1, $2, $3, $4, $5)',
      [i, `ORD-${String(i).padStart(5, '0')}`, customerId, total, 'pending'],
    );

    for (let j = 0; j < ITEMS_PER_ORDER; j += 1) {
      const productId = ((i * 3 + j * 7) % PRODUCT_COUNT) + 1;
      await pool.query(
        'INSERT INTO order_items (id, order_id, product_id, quantity, unit_cents) VALUES ($1, $2, $3, $4, $5)',
        [itemId, i, productId, 1, 1000],
      );
      itemId += 1;
    }
  }
  await pool.query("SELECT setval('orders_id_seq', $1)", [ORDER_COUNT]);
  await pool.query("SELECT setval('order_items_id_seq', $1)", [itemId - 1]);

  const counts = await pool.query<{ orders: string; items: string }>(`
    SELECT (SELECT count(*) FROM orders)::text AS orders,
           (SELECT count(*) FROM order_items)::text AS items
  `);
  console.log(`[seed] Listo: ${counts.rows[0]?.orders} pedidos, ${counts.rows[0]?.items} items.`);
}

if (isMainModule(import.meta.url)) {
  const pool = createPool();
  seed(pool)
    .then(async () => {
      await pool.end();
      process.exit(0);
    })
    .catch(async (error: unknown) => {
      console.error(error);
      await pool.end();
      process.exit(1);
    });
}
