/**
 * Dominio de pagos idempotentes.
 *
 * Es la base del M3 y, a la vez, la pieza que mas se parece al Ledger Engine
 * del segundo proyecto insignia: aqui no se puede mutar un cobro ya hecho, y
 * cada mutacion deja rastro.
 *
 * CONCEPTO CENTRAL
 * ---------------
 * Una operacion idempotente es una que, ejecutada N veces con la misma
 * entrada, produce el MISMO resultado que ejecutada una vez. En pagos, eso
 * significa que un reintento de webhook no puede cobrar dos veces.
 *
 * La clave de idempotencia identifica la INTENCION de la operacion, no su
 * ejecucion. Si el cliente reintenta con la misma clave, el servidor
 * devuelve el resultado original en vez de ejecutar de nuevo.
 *
 * LAS TRES PREGUNTAS QUE EL DOMAINIO RESPONDE
 * -------------------------------------------
 * 1. ¿Es valida esta clave?         (formato, longitud, no vacia)
 * 2. ¿Puedo ejecutar esta operacion? (mismo payload que la vez guardada)
 * 3. ¿Que resultado debo devolver?    (el original, si ya se ejecuto)
 *
 * EL DOMINIO NO SABE NADA DE LA BASE DE DATOS NI DE REDIS
 * -------------------------------------------------------
 * Solo decide. Eso permite testearlo sin infraestructura y, sobre todo,
 * permite que el M3 tenga DOS mecanismos (naive y con almacenamiento
 * atomico) que produzcan EXACTAMENTE el mismo resultado logico, igual que
 * hizo el M2 con sus tres mecanismos de concurrencia.
 */

/** Longitud maxima aceptada para una clave de idempotencia. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/** Longitud minima. Una clave mas corta es casi seguro un error. */
export const MIN_IDEMPOTENCY_KEY_LENGTH = 8;

/**
 * Clave de idempotencia validada.
 *
 * El tipo con marca (`__brand`) hace que TypeScript exija la validacion en
 * runtime antes de usar la clave: no se puede construir una clave invalida
 * por descuido en un call site.
 */
export type IdempotencyKey = string & { readonly __brand: 'IdempotencyKey' };

/**
 * Verifica si una cadena es una clave de idempotencia valida.
 *
 * Formato: entre 8 y 255 caracteres, sin espacios al principio ni al final.
 * No se imponen letras, numeros ni guiones porque los proveedores de pago
 * usan formatos distintos (UUID, ULID, hash, string libre).
 */
export function isValidIdempotencyKey(value: string): boolean {
  if (value.length < MIN_IDEMPOTENCY_KEY_LENGTH) {
    return false;
  }
  if (value.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return false;
  }
  // Espacios al borde: casi siempre son un bug de serializacion, no una
  // clave intencional.
  if (value !== value.trim()) {
    return false;
  }
  return true;
}

/**
 * Construye una clave de idempotencia validada.
 *
 * Lanza si la clave no es valida. Es preferible fallar en el borde del
 * dominio, con un mensaje claro, que persistir una clave inutilizable y
 * descubrirlo semanas despues cuando un cliente reporta que su webhook no
 * se procesa.
 */
export function idempotencyKey(value: string): IdempotencyKey {
  if (!isValidIdempotencyKey(value)) {
    throw new InvalidIdempotencyKeyError(value);
  }
  return value as IdempotencyKey;
}

/** Error de clave de idempotencia invalida. */
export class InvalidIdempotencyKeyError extends Error {
  readonly received: string;
  readonly reason: string;

  constructor(value: string) {
    const reason =
      value.length < MIN_IDEMPOTENCY_KEY_LENGTH
        ? `debe tener al menos ${MIN_IDEMPOTENCY_KEY_LENGTH} caracteres`
        : value.length > MAX_IDEMPOTENCY_KEY_LENGTH
          ? `no puede superar ${MAX_IDEMPOTENCY_KEY_LENGTH} caracteres`
          : 'no puede tener espacios al principio ni al final';
    super(`Clave de idempotencia invalida: ${reason} (recibido: ${JSON.stringify(value)})`);
    this.name = 'InvalidIdempotencyKeyError';
    this.received = value;
    this.reason = reason;
  }
}

/**
 * Payload de una peticion de cobro.
 *
 * Se modela como datos inmutables y con campos explicitos (no un objeto
 * generico) porque es lo que se compara para decidir si dos peticiones con
 * la misma clave son la misma operacion.
 */
export interface PaymentRequest {
  /** Identificador del cliente que paga. */
  customerId: number;
  /** Importe en centavos. Enteros, nunca coma flotante. */
  amountCents: number;
  /** Moneda ISO 4217 en mayusculas. */
  currency: string;
  /** Referencia opaca del proveedor de pago. */
  providerReference: string;
}

/** Error de payload de pago invalido. */
export class InvalidPaymentRequestError extends Error {
  readonly field: string;

  constructor(field: string, detail: string) {
    super(`Peticion de pago invalida en '${field}': ${detail}`);
    this.name = 'InvalidPaymentRequestError';
    this.field = field;
  }
}

/**
 * Valida una peticion de pago.
 *
 * Devuelve una version normalizada (la moneda en mayusculas) o lanza con el
 * campo exacto que fallo. Normalizar es importante: dos peticiones que
 * difieren solo en la caja de la moneda SON la misma operacion, y tratarlas
 * como distintas haria que un reintento se procesara dos veces.
 */
export function validatePaymentRequest(request: PaymentRequest): PaymentRequest {
  if (!Number.isInteger(request.amountCents) || request.amountCents <= 0) {
    throw new InvalidPaymentRequestError(
      'amountCents',
      'debe ser un entero positivo (los importes se manejan en centavos, nunca en coma flotante)',
    );
  }

  if (!Number.isInteger(request.customerId) || request.customerId <= 0) {
    throw new InvalidPaymentRequestError('customerId', 'debe ser un entero positivo');
  }

  const currency = request.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new InvalidPaymentRequestError(
      'currency',
      `debe ser un codigo ISO 4217 de 3 letras (recibido: ${JSON.stringify(request.currency)})`,
    );
  }

  if (request.providerReference.trim().length === 0) {
    throw new InvalidPaymentRequestError('providerReference', 'no puede estar vacio');
  }

  return {
    customerId: request.customerId,
    amountCents: request.amountCents,
    currency,
    providerReference: request.providerReference.trim(),
  };
}

/**
 * Huella estable de una peticion de pago.
 *
 * Dos peticiones con la MISMA clave de idempotencia pero distinta huella
 * son un CONFLICTO: el cliente esta reusando la clave para una operacion
 * distinta. No es un reintento, es un error, y tratarlo como reintento
 * devolveria el resultado de un cobro anterior por un pago nuevo.
 *
 * La huella se calcula con campos ordenados explicitamente, no con
 * JSON.stringify del objeto: el orden de las claves de un objeto en JS no
 * esta garantizado, y una huella que cambia con el orden no sirve para
 * comparar nada.
 */
export function paymentFingerprint(request: PaymentRequest): string {
  const canonical = [
    `customer:${request.customerId}`,
    `amount:${request.amountCents}`,
    `currency:${request.currency}`,
    `provider:${request.providerReference}`,
  ].join('|');
  return canonical;
}

/** Resultado de ejecutar (o recuperar) una operacion de pago. */
export interface PaymentOutcome {
  /** Identificador del pago en el sistema. */
  paymentId: string;
  /** Estado del pago. */
  status: 'succeeded' | 'failed';
  /** Importe cobrado, en centavos. */
  amountCents: number;
  /** Moneda del cobro. */
  currency: string;
  /** true si el resultado vino de una ejecucion anterior (no se cobro de nuevo). */
  replayed: boolean;
}

/** Como se determino el resultado de una peticion con clave de idempotencia. */
export type IdempotencyDecision =
  /** La clave es nueva: hay que ejecutar la operacion. */
  | { action: 'execute'; fingerprint: string }
  /** La clave existe con la misma huella: hay que devolver el resultado guardado. */
  | { action: 'replay'; previous: PaymentOutcome }
  /** La clave existe con otra huella: el cliente reuso la clave por error. */
  | { action: 'conflict'; previousFingerprint: string; currentFingerprint: string };

/**
 * Decide que hacer con una peticion que llega con clave de idempotencia.
 *
 * ESTA ES LA FUNCION CENTRAL DEL DOMINIO. Es pura: recibe el estado
 * guardado y devuelve la decision. No toca la base de datos ni Redis.
 *
 * Los dos mecanismos de almacenamiento del M3 (naive y atomico) consultan
 * este estado y aplican ESTA decision. Por eso producen el mismo resultado
 * logico: la diferencia esta en como consultan y escriben, no en que
 * decidir.
 *
 * @param existing lo que hay guardado para esa clave, si hay algo
 * @param request la peticion entrante, ya validada y normalizada
 */
export function decideIdempotency(
  existing: { fingerprint: string; outcome: PaymentOutcome } | undefined,
  request: PaymentRequest,
): IdempotencyDecision {
  const fingerprint = paymentFingerprint(request);

  if (!existing) {
    return { action: 'execute', fingerprint };
  }

  if (existing.fingerprint !== fingerprint) {
    return {
      action: 'conflict',
      previousFingerprint: existing.fingerprint,
      currentFingerprint: fingerprint,
    };
  }

  return {
    action: 'replay',
    previous: { ...existing.outcome, replayed: true },
  };
}

/**
 * Error de conflicto de clave de idempotencia.
 *
 * Se lanza cuando el cliente reusa una clave para una operacion distinta.
 * Es un error del cliente, no del servidor: la respuesta correcta es
 * rechazar con 409 y explicar cual fue el conflicto, no cobrar.
 */
export class IdempotencyConflictError extends Error {
  readonly key: string;
  readonly previousFingerprint: string;
  readonly currentFingerprint: string;

  constructor(key: string, previousFingerprint: string, currentFingerprint: string) {
    super(
      `La clave de idempotencia ${key} ya se uso para una operacion distinta. ` +
        'Cada operacion necesita su propia clave.',
    );
    this.name = 'IdempotencyConflictError';
    this.key = key;
    this.previousFingerprint = previousFingerprint;
    this.currentFingerprint = currentFingerprint;
  }
}

/**
 * Genera una clave de idempotencia a partir de datos del negocio.
 *
 * No es un UUID aleatorio: es deterministico. Dos intentos de cobrar la
 * misma operacion generan la MISMA clave, que es justo lo que hace que el
 * mecanismo de idempotencia funcione cuando el cliente no manda clave.
 */
export function deriveIdempotencyKey(
  customerId: number,
  providerReference: string,
  amountCents: number,
): IdempotencyKey {
  const canonical = `pay:${customerId}:${providerReference.trim()}:${amountCents}`;
  // El hash da una longitud estable dentro de los limites y evita exponer
  // datos del negocio en una clave que puede acabar en logs.
  let hash = 0;
  for (let i = 0; i < canonical.length; i += 1) {
    hash = (hash * 31 + canonical.charCodeAt(i)) | 0;
  }
  const unsigned = (hash >>> 0).toString(16).padStart(8, '0');
  return idempotencyKey(`idem_${unsigned}`);
}
