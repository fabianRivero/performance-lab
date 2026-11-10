import { randomUUID } from 'node:crypto';
import type { InstrumentedPool } from '../../infrastructure/persistence/database.js';
import {
  decideIdempotency,
  validatePaymentRequest,
  type IdempotencyKey,
  type PaymentOutcome,
  type PaymentRequest,
} from '../../domain/payments/idempotency.js';

/**
 * Modulo M3 - Idempotencia en el procesamiento de pagos.
 *
 * PROBLEMA
 * --------
 * Un proveedor de pagos envia un webhook de "pago realizado". La red falla
 * a mitad de camino. El proveedor no sabe si llego, asi que REINTENTA. Si el
 * servidor cobra dos veces, el cliente recibio el importe duplicado y el
 * soporte tiene que devolver el dinero.
 *
 * El reintento es la norma, no la excepcion: los proveedores de pago
 * reintentan por timeout, por red inestable y por webhooks duplicados que
 * ellos mismos generan. Un sistema de pagos que no es idempotente no
 * funciona en produccion.
 *
 * SOLUCION
 * --------
 * El cliente envia una clave de idempotencia que identifica la INTENCION de
 * la operacion. El servidor guarda el resultado de la primera ejecucion
 * asociado a esa clave. Un reintento con la misma clave devuelve ese
 * resultado sin cobrar de nuevo.
 *
 * DOS MECANISMOS, MISMO RESULTADO LOGICO
 * -------------------------------------
 *   - Modo naive:      consulta la clave, si no existe cobra, y recien
 *                      DESPUES guarda el resultado. Hay una ventana entre
 *                      el cobro y el guardado: dos reintentos simultaneos
 *                      pueden cobrar dos veces.
 *   - Modo optimized:  reserva la clave de forma atomica ANTES de cobrar.
 *                      El segundo reintento ve la clave ya reservada y
 *                      devuelve el resultado en curso o el ya guardado.
 *
 * El dominio (decideIdempotency) es el MISMO en los dos: decide que hacer
 * con la peticion. Lo que cambia es el mecanismo de reserva y de guardado.
 * Esa es la garantia de que la comparacion sea valida.
 *
 * LA TERCIA VARIANTE
 * ------------------
 * `persist-first` es la variante mas simple y la que se usa en produccion
 * cuando la operacion de cobro es idempotente del lado del proveedor: se
 * guarda primero el resultado y se cobra despues. Se incluye para comparar
 * las tres y ver el trade-off entre ventana de carrera y complejidad.
 */

/** Estado guardado para una clave de idempotencia. */
export interface StoredIdempotencyRecord {
  fingerprint: string;
  outcome: PaymentOutcome;
  createdAt: Date;
}

/**
 * Interfaz que implementan los tres mecanismos de almacenamiento.
 *
 * La razon de esta interfaz: el M3 tiene tres mecanismos, y todos deben
 * producir el mismo resultado logico. Al definirlos contra el mismo
 * contrato, esa equivalencia queda estructural y no depende de que los
 * tests la comprueben caso por caso.
 */
export interface IdempotencyStore {
  /** Busca el registro de una clave. */
  find(key: IdempotencyKey): Promise<StoredIdempotencyRecord | undefined>;
  /**
   * Guarda el resultado de una operacion para esa clave.
   *
   * En una implementacion atomica, una escritura duplicada NO debe
   * sobrescribir el resultado original.
   */
  save(key: IdempotencyKey, record: StoredIdempotencyRecord): Promise<void>;
  /**
   * Intenta reservar la clave de forma atomica.
   *
   * Devuelve true si la reservo (puede proceder a cobrar), false si ya
   * estaba reservada (otro reintento esta en curso o ya termino).
   *
   * La implementacion naive devuelve siempre true: no reserva, simplemente
   * consulta y guarda despues. Esa es exactamente su debilidad.
   */
  reserve(key: IdempotencyKey, fingerprint: string): Promise<boolean>;
}

/**
 * MODO NAIVE - cobrar y despues guardar.
 *
 * La secuencia es la que escribe la mayoria de los sistemas sin pensar en
 * el problema:
 *
 *   1. SELECT del registro por la clave. Si existe, devolver el resultado.
 *   2. COBRAR.
 *   3. INSERT del resultado con la clave.
 *
 * El fallo esta entre 2 y 3: si el servidor se cae despues de cobrar y
 * antes de guardar, el reintento no encuentra la clave y cobra OTRA VEZ.
 * El cobro quedo hecho y no hay registro de el: el peor estado posible,
 * porque ni siquiera se puede detectar mirando la base.
 *
 * A eso se suma que dos reintentos simultaneos pueden pasar el paso 1 al
 * mismo tiempo y ambos cobrar.
 */
export class NaiveIdempotencyStore implements IdempotencyStore {
  private readonly pool: InstrumentedPool;

  constructor(pool: InstrumentedPool) {
    this.pool = pool;
  }

  async find(key: IdempotencyKey): Promise<StoredIdempotencyRecord | undefined> {
    const rows = await this.pool.query<{
      fingerprint: string;
      payment_id: string;
      status: PaymentOutcome['status'];
      amount_cents: number;
      currency: string;
      created_at: Date;
    }>(
      `SELECT fingerprint, payment_id, status, amount_cents, currency, created_at
         FROM idempotency_records
        WHERE key = $1`,
      [key],
    );

    const row = rows.rows[0];
    if (!row) {
      return undefined;
    }

    return {
      fingerprint: row.fingerprint,
      outcome: {
        paymentId: row.payment_id,
        status: row.status,
        amountCents: row.amount_cents,
        currency: row.currency,
        replayed: false,
      },
      createdAt: row.created_at,
    };
  }

  async save(key: IdempotencyKey, record: StoredIdempotencyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_records
         (key, fingerprint, payment_id, status, amount_cents, currency, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (key) DO NOTHING`,
      [
        key,
        record.fingerprint,
        record.outcome.paymentId,
        record.outcome.status,
        record.outcome.amountCents,
        record.outcome.currency,
        record.createdAt,
      ],
    );
  }

  async reserve(): Promise<boolean> {
    // El modo naive NO reserva. Siempre dice que puede proceder, que es
    // exactamente por donde entra la carrera.
    return true;
  }
}

/**
 * MODO OPTIMIZED - reservar la clave antes de cobrar.
 *
 * La reserva es un INSERT con `ON CONFLICT DO NOTHING`: el motor de la base
 * de datos decide atomicamente si la clave es nueva. Si dos reintentos
 * simultaneos intentan reservarla, UNO gana y el otro recibe false.
 *
 * El que pierde no cobra: espera a que el que gane termine y devuelve su
 * resultado.
 *
 * La ventana de carrera no desaparece: se reduce a la ventana entre la
 * reserva y el guardado del resultado. Durante esa ventana, un reintento
 * ve la clave reservada pero sin resultado, y debe esperar en vez de
 * cobrar.
 */
export class AtomicIdempotencyStore implements IdempotencyStore {
  private readonly pool: InstrumentedPool;

  constructor(pool: InstrumentedPool) {
    this.pool = pool;
  }

  async find(key: IdempotencyKey): Promise<StoredIdempotencyRecord | undefined> {
    const rows = await this.pool.query<{
      fingerprint: string;
      payment_id: string | null;
      status: PaymentOutcome['status'] | null;
      amount_cents: number | null;
      currency: string | null;
      created_at: Date;
    }>(
      `SELECT fingerprint, payment_id, status, amount_cents, currency, created_at
         FROM idempotency_records
        WHERE key = $1`,
      [key],
    );

    const row = rows.rows[0];
    if (!row) {
      return undefined;
    }

    // status null significa "reservada pero en curso": todavia no hay
    // resultado que devolver.
    if (row.status === null || row.payment_id === null) {
      return {
        fingerprint: row.fingerprint,
        outcome: {
          paymentId: '',
          status: 'succeeded',
          amountCents: 0,
          currency: '',
          replayed: false,
        },
        createdAt: row.created_at,
      };
    }

    return {
      fingerprint: row.fingerprint,
      outcome: {
        paymentId: row.payment_id,
        status: row.status,
        amountCents: row.amount_cents ?? 0,
        currency: row.currency ?? '',
        replayed: false,
      },
      createdAt: row.created_at,
    };
  }

  async save(key: IdempotencyKey, record: StoredIdempotencyRecord): Promise<void> {
    await this.pool.query(
      `UPDATE idempotency_records
          SET payment_id = $2, status = $3, amount_cents = $4, currency = $5, created_at = $6
        WHERE key = $1`,
      [
        key,
        record.outcome.paymentId,
        record.outcome.status,
        record.outcome.amountCents,
        record.outcome.currency,
        record.createdAt,
      ],
    );
  }

  async reserve(key: IdempotencyKey, fingerprint: string): Promise<boolean> {
    const rows = await this.pool.query(
      `INSERT INTO idempotency_records (key, fingerprint, created_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO NOTHING
       RETURNING key`,
      [key, fingerprint],
    );
    return rows.rowCount === 1;
  }
}

/**
 * Resultado de procesar una peticion de pago con clave de idempotencia.
 */
export interface ProcessPaymentResult {
  outcome: PaymentOutcome;
  /** true si el resultado vino de una ejecucion anterior. */
  replayed: boolean;
  /** Consultas SQL ejecutadas. */
  queries: number;
}

/**
 * Simula el cobro contra el proveedor de pagos.
 *
 * Es una funcion inyectada a proposito: el modulo debe poder probarse sin
 * un proveedor real, y el mecanismo de idempotencia debe ser
 * independiente de como se cobra.
 */
export type PaymentProcessor = (request: PaymentRequest) => Promise<PaymentOutcome>;

/**
 * Procesa un pago con clave de idempotencia usando el mecanismo dado.
 *
 * El flujo es identico para los tres mecanismos; lo que cambia es el store.
 * Esa es la garantia de que la comparacion del modulo es valida.
 */
export async function processPayment(
  pool: InstrumentedPool,
  store: IdempotencyStore,
  processor: PaymentProcessor,
  key: IdempotencyKey,
  request: PaymentRequest,
): Promise<ProcessPaymentResult> {
  const before = pool.queryCount();
  const normalized = validatePaymentRequest(request);

  // 1. Consultar el estado guardado para esa clave.
  const existing = await store.find(key);

  // 2. El dominio decide. Es la MISMA funcion para los tres mecanismos.
  const decision = decideIdempotency(existing, normalized);

  if (decision.action === 'conflict') {
    // La clave se reuso para una operacion distinta. Se propaga el error.
    const { IdempotencyConflictError } = await import('../../domain/payments/idempotency.js');
    throw new IdempotencyConflictError(
      key,
      decision.previousFingerprint,
      decision.currentFingerprint,
    );
  }

  if (decision.action === 'replay') {
    // Ya se ejecuto: se devuelve el resultado original sin cobrar.
    return {
      outcome: decision.previous,
      replayed: true,
      queries: pool.queryCount() - before,
    };
  }

  // 3. Reservar la clave. En el modo atomico, aqui es donde dos reintentos
  //    simultaneos se separan: uno reserva, el otro recibe false.
  const reserved = await store.reserve(key, decision.fingerprint);

  if (!reserved) {
    // Otro reintento esta en curso. Se espera a que termine y se devuelve
    // su resultado. Es la ventana que el modo atomico reduce pero no
    // elimina por completo.
    const settled = await waitForResult(store, key);
    return {
      outcome: { ...settled, replayed: true },
      replayed: true,
      queries: pool.queryCount() - before,
    };
  }

  // 4. Cobrar. Esta es la operacion que no se puede repetir.
  const outcome = await processor(normalized);

  // 5. Guardar el resultado para que los reintentos lo recuperen.
  await store.save(key, {
    fingerprint: decision.fingerprint,
    outcome,
    createdAt: new Date(),
  });

  return { outcome, replayed: false, queries: pool.queryCount() - before };
}

/**
 * Espera a que una operacion reservada termine y devuelva su resultado.
 *
 * Sondea con un intervalo pequeno y un tope de intentos. El tope es
 * importante: si la operacion original quedo colgada (el servidor se caido
 * entre reservar y guardar), esperar para siempre es peor que fallar con un
 * error claro.
 */
async function waitForResult(
  store: IdempotencyStore,
  key: IdempotencyKey,
  maxAttempts = 50,
  intervalMs = 20,
): Promise<PaymentOutcome> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const record = await store.find(key);
    if (record && record.outcome.paymentId !== '') {
      return record.outcome;
    }
  }
  throw new Error(
    `La operacion con la clave ${key} no se resolvio tras ${maxAttempts} intentos. ` +
      'La operacion original quedo inconclusa.',
  );
}

/**
 * Procesador de pagos simulado, con un registro de lo cobrado.
 *
 * El registro es lo que permite al test afirmar "se cobro una sola vez":
 * no mira el resultado, mira el lado del proveedor.
 */
export interface RecordingProcessor {
  processor: PaymentProcessor;
  /** Todos los cobros ejecutados, en orden. */
  charges: PaymentRequest[];
}

export function createRecordingProcessor(
  options: { fail?: boolean; delayMs?: number } = {},
): RecordingProcessor {
  const charges: PaymentRequest[] = [];

  const processor: PaymentProcessor = async (request) => {
    charges.push(request);

    if (options.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }

    if (options.fail) {
      return {
        paymentId: randomUUID(),
        status: 'failed',
        amountCents: request.amountCents,
        currency: request.currency,
        replayed: false,
      };
    }

    return {
      paymentId: randomUUID(),
      status: 'succeeded',
      amountCents: request.amountCents,
      currency: request.currency,
      replayed: false,
    };
  };

  return { processor, charges };
}
