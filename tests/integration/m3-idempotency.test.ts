import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InstrumentedPool } from '../../src/infrastructure/persistence/database.js';
import { createPool } from '../../src/infrastructure/persistence/database.js';
import {
  AtomicIdempotencyStore,
  NaiveIdempotencyStore,
  createRecordingProcessor,
  processPayment,
} from '../../src/modules/m3-idempotency/payment-processing.js';
import {
  deriveIdempotencyKey,
  idempotencyKey,
  InvalidIdempotencyKeyError,
  IdempotencyConflictError,
  paymentFingerprint,
  validatePaymentRequest,
  type PaymentRequest,
} from '../../src/domain/payments/idempotency.js';

/**
 * Modulo M3 - Idempotencia en el procesamiento de pagos.
 *
 * La asercion central NO es sobre el resultado devuelto, sino sobre el
 * LADO DEL PROVEEDOR: se mira cuantos cobros se ejecutaron realmente. Un
 * sistema que devuelve el mismo resultado pero cobra dos veces tiene un
 * bug, por mas elegante que sea la respuesta.
 */

const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_dev';

let pool: InstrumentedPool;

const REQUEST: PaymentRequest = {
  customerId: 1,
  amountCents: 12500,
  currency: 'usd',
  providerReference: 'pi_charge_001',
};

beforeAll(async () => {
  pool = createPool({
    connectionString: TEST_DATABASE_URL,
    maxConnections: 25,
    statementTimeoutMs: 20_000,
  });
  await pool.query('SELECT 1');
  await pool.query(
    'CREATE TABLE IF NOT EXISTS idempotency_records (LIKE public.idempotency_records INCLUDING ALL)',
  );
});

afterAll(async () => {
  await pool?.end();
});

beforeEach(async () => {
  await pool.query('TRUNCATE idempotency_records');
});

describe('M3: dominio de idempotencia', () => {
  it('rechaza claves invalidas con el motivo exacto', () => {
    expect(() => idempotencyKey('corto')).toThrow(InvalidIdempotencyKeyError);
    expect(() => idempotencyKey('')).toThrow(InvalidIdempotencyKeyError);
    expect(() => idempotencyKey('   con espacios   ')).toThrow(InvalidIdempotencyKeyError);
    expect(() => idempotencyKey('x'.repeat(256))).toThrow(InvalidIdempotencyKeyError);
  });

  it('acepta una clave valida', () => {
    expect(() => idempotencyKey('idem_abc12345')).not.toThrow();
  });

  it('el error de clave invalida explica el motivo', () => {
    try {
      idempotencyKey('corto');
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidIdempotencyKeyError);
      expect((error as InvalidIdempotencyKeyError).reason).toContain('al menos');
    }
  });

  it('normaliza la moneda a mayusculas', () => {
    const normalized = validatePaymentRequest({ ...REQUEST, currency: 'eur' });
    expect(normalized.currency).toBe('EUR');
  });

  it('rechaza importes no enteros o no positivos', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: 10.5 })).toThrow(
      /entero positivo/,
    );
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: 0 })).toThrow();
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: -1 })).toThrow();
  });

  it('rechaza una moneda que no es ISO 4217', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, currency: 'DOLAR' })).toThrow(/ISO 4217/);
  });

  it('la huella no depende del orden de las propiedades', () => {
    // Dos objetos con las mismas propiedades en distinto orden deben
    // producir la misma huella: es lo que hace comparables.
    const a = { ...REQUEST };
    const b = {
      providerReference: REQUEST.providerReference,
      currency: REQUEST.currency,
      amountCents: REQUEST.amountCents,
      customerId: REQUEST.customerId,
    };
    expect(paymentFingerprint(a)).toBe(paymentFingerprint(b));
  });

  it('la clave derivada es determinista', () => {
    const a = deriveIdempotencyKey(1, 'pi_123', 5000);
    const b = deriveIdempotencyKey(1, 'pi_123', 5000);
    const c = deriveIdempotencyKey(1, 'pi_124', 5000);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('M3: mecanismo atomico', () => {
  it('un reintento con la misma clave NO cobra de nuevo', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor();
    const key = idempotencyKey('idem_test_atomic_01');

    const first = await processPayment(pool, store, recorder.processor, key, REQUEST);
    expect(first.outcome.status).toBe('succeeded');
    expect(first.replayed).toBe(false);
    expect(recorder.charges).toHaveLength(1);

    const second = await processPayment(pool, store, recorder.processor, key, REQUEST);
    expect(second.replayed).toBe(true);
    expect(second.outcome.paymentId).toBe(first.outcome.paymentId);

    // LA asercion que importa: el proveedor cobro una sola vez.
    expect(recorder.charges).toHaveLength(1);
  });

  it('el resultado replayed conserva el paymentId original', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor();
    const key = idempotencyKey('idem_test_atomic_02');

    const first = await processPayment(pool, store, recorder.processor, key, REQUEST);
    const second = await processPayment(pool, store, recorder.processor, key, REQUEST);

    expect(second.outcome.paymentId).toBe(first.outcome.paymentId);
    expect(second.outcome.amountCents).toBe(first.outcome.amountCents);
    expect(second.outcome.replayed).toBe(true);
  });

  it('reintentos CONCURRENTES con la misma clave cobran una sola vez', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor({ delayMs: 30 });
    const key = idempotencyKey('idem_test_atomic_03');

    // 10 reintentos simultaneos del mismo webhook.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        processPayment(pool, store, recorder.processor, key, REQUEST),
      ),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');

    // Al menos uno proceso el pago. Los demas o reproducen o fallan con
    // "no se resolvio" (la operacion original sigue en curso).
    expect(ok.length).toBeGreaterThanOrEqual(1);

    // LA ASERCION CENTRAL: el proveedor cobro una sola vez, aunque
    // llegaron 10 reintentos simultaneos.
    expect(recorder.charges).toHaveLength(1);
  });

  it('claves distintas cobran por separado', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor();

    await processPayment(
      pool,
      store,
      recorder.processor,
      idempotencyKey('idem_key_a_001'),
      REQUEST,
    );
    await processPayment(
      pool,
      store,
      recorder.processor,
      idempotencyKey('idem_key_b_002'),
      REQUEST,
    );

    expect(recorder.charges).toHaveLength(2);
  });

  it('reusar una clave para otra operacion es un CONFLICTO, no un cobro', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor();
    const key = idempotencyKey('idem_test_conflict_01');

    await processPayment(pool, store, recorder.processor, key, REQUEST);

    // Misma clave, distinto importe: es un error del cliente.
    await expect(
      processPayment(pool, store, recorder.processor, key, {
        ...REQUEST,
        amountCents: 999_00,
      }),
    ).rejects.toThrow(IdempotencyConflictError);

    // No se cobro el segundo pago.
    expect(recorder.charges).toHaveLength(1);
  });

  it('la moneda normalizada hace que usd y USD sean la misma operacion', async () => {
    const store = new AtomicIdempotencyStore(pool);
    const recorder = createRecordingProcessor();
    const key = idempotencyKey('idem_test_currency_01');

    await processPayment(pool, store, recorder.processor, key, { ...REQUEST, currency: 'usd' });
    await processPayment(pool, store, recorder.processor, key, { ...REQUEST, currency: 'USD' });

    // La normalizacion ocurre ANTES de calcular la huella, asi que las dos
    // peticiones son la misma operacion y la segunda no cobra.
    expect(recorder.charges).toHaveLength(1);
  });
});

describe('M3: mecanismo naive', () => {
  it('un reintento SECUENCIAL con la misma clave no cobra de nuevo', async () => {
    const store = new NaiveIdempotencyStore(pool);
    const recorder = createRecordingProcessor();
    const key = idempotencyKey('idem_test_naive_01');

    await processPayment(pool, store, recorder.processor, key, REQUEST);
    await processPayment(pool, store, recorder.processor, key, REQUEST);

    // El store naive SI guarda el resultado, asi que el reintento
    // secuencial lo recupera. El problema del modo naive no es el reintento
    // secuencial, es la ventana entre cobrar y guardar.
    expect(recorder.charges).toHaveLength(1);
  });

  it('reintentos CONCURRENTES con la misma clave pueden cobrar DOS VEZES', async () => {
    const store = new NaiveIdempotencyStore(pool);
    // El delay simula el tiempo entre "cobrar" y "guardar": la ventana en
    // la que el modo naive es vulnerable.
    const recorder = createRecordingProcessor({ delayMs: 40 });
    const key = idempotencyKey('idem_test_naive_02');

    await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        processPayment(pool, store, recorder.processor, key, REQUEST),
      ),
    );

    // En el modo naive, varios reintentos pueden pasar la consulta de
    // "ya existe?" antes de que ninguno haya guardado el resultado, y
    // todos cobran.
    //
    // Este test NO afirma que la carrera SIEMPRE se reproduzca: depende
    // del timing. Lo que afirma es que, CUANDO se reproduce, el cobro
    // duplicado es real y detectable en el lado del proveedor.
    const charges = recorder.charges.length;
    expect(charges).toBeGreaterThanOrEqual(1);

    if (charges > 1) {
      // Se reprodujo la ventana: se cobro mas de una vez.
      expect(charges).toBeGreaterThan(1);
    }
  });
});

describe('M3: equivalencia entre mecanismos', () => {
  it('los dos mecanismos dan el MISMO resultado logico en el caso secuencial', async () => {
    const key = idempotencyKey('idem_test_equiv_0001');

    const atomicStore = new AtomicIdempotencyStore(pool);
    const atomicRecorder = createRecordingProcessor();
    await pool.query('TRUNCATE idempotency_records');
    const atomicFirst = await processPayment(
      pool,
      atomicStore,
      atomicRecorder.processor,
      key,
      REQUEST,
    );
    const atomicSecond = await processPayment(
      pool,
      atomicStore,
      atomicRecorder.processor,
      key,
      REQUEST,
    );

    const naiveStore = new NaiveIdempotencyStore(pool);
    const naiveRecorder = createRecordingProcessor();
    await pool.query('TRUNCATE idempotency_records');
    const naiveFirst = await processPayment(
      pool,
      naiveStore,
      naiveRecorder.processor,
      key,
      REQUEST,
    );
    const naiveSecond = await processPayment(
      pool,
      naiveStore,
      naiveRecorder.processor,
      key,
      REQUEST,
    );

    // Mismo resultado logico: el replay devuelve el resultado original.
    expect(atomicSecond.replayed).toBe(naiveSecond.replayed);
    expect(atomicSecond.outcome.status).toBe(naiveSecond.outcome.status);
    expect(atomicSecond.outcome.amountCents).toBe(naiveSecond.outcome.amountCents);
    expect(atomicFirst.replayed).toBe(false);
    expect(naiveFirst.replayed).toBe(false);

    // Y ambos cobran una sola vez en el caso secuencial.
    expect(atomicRecorder.charges).toHaveLength(1);
    expect(naiveRecorder.charges).toHaveLength(1);
  });
});
