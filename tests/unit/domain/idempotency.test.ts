import { describe, expect, it } from 'vitest';
import {
  deriveIdempotencyKey,
  idempotencyKey,
  InvalidIdempotencyKeyError,
  InvalidPaymentRequestError,
  IdempotencyConflictError,
  isValidIdempotencyKey,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MIN_IDEMPOTENCY_KEY_LENGTH,
  paymentFingerprint,
  validatePaymentRequest,
  type PaymentRequest,
} from '../../../src/domain/payments/idempotency.js';

/**
 * Tests del dominio de idempotencia.
 *
 * El dominio es puro: no toca la base de datos ni Redis. Por eso estos tests
 * corren en la suite unitaria, sin infraestructura.
 *
 * Lo que se verifica aca es la DECISION: que una clave invalida se rechace,
 * que dos peticiones que solo difieren en la caja de la moneda sean la misma
 * operacion, y que reusar una clave para otra operacion se detecte como
 * conflicto y no como reintento.
 */

const REQUEST: PaymentRequest = {
  customerId: 1,
  amountCents: 12500,
  currency: 'USD',
  providerReference: 'pi_charge_001',
};

describe('dominio: clave de idempotencia', () => {
  it('acepta una clave valida', () => {
    expect(isValidIdempotencyKey('idem_abc12345')).toBe(true);
    expect(() => idempotencyKey('idem_abc12345')).not.toThrow();
  });

  it('rechaza una clave demasiado corta', () => {
    expect(isValidIdempotencyKey('corto')).toBe(false);
    expect(() => idempotencyKey('corto')).toThrow(InvalidIdempotencyKeyError);
  });

  it('rechaza una clave demasiado larga', () => {
    const long = 'x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1);
    expect(isValidIdempotencyKey(long)).toBe(false);
    expect(() => idempotencyKey(long)).toThrow(InvalidIdempotencyKeyError);
  });

  it('acepta una clave exactamente en el limite inferior y superior', () => {
    expect(isValidIdempotencyKey('x'.repeat(MIN_IDEMPOTENCY_KEY_LENGTH))).toBe(true);
    expect(isValidIdempotencyKey('x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH))).toBe(true);
  });

  it('rechaza espacios al borde', () => {
    // Un espacio al borde es casi siempre un bug de serializacion.
    expect(isValidIdempotencyKey(' clave_con_espacio ')).toBe(false);
  });

  it('el error explica el motivo y muestra lo recibido', () => {
    try {
      idempotencyKey('corto');
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidIdempotencyKeyError);
      const err = error as InvalidIdempotencyKeyError;
      expect(err.reason).toContain('al menos');
      expect(err.received).toBe('corto');
    }
  });
});

describe('dominio: validacion de la peticion de pago', () => {
  it('acepta una peticion valida', () => {
    expect(validatePaymentRequest(REQUEST)).toEqual(REQUEST);
  });

  it('normaliza la moneda a mayusculas', () => {
    const normalized = validatePaymentRequest({ ...REQUEST, currency: 'eur' });
    expect(normalized.currency).toBe('EUR');
  });

  it('normaliza el providerReference quitando espacios', () => {
    const normalized = validatePaymentRequest({ ...REQUEST, providerReference: '  pi_1  ' });
    expect(normalized.providerReference).toBe('pi_1');
  });

  it('rechaza un importe no entero', () => {
    // Los importes se manejan en centavos: un float introduce error de
    // redondeo que se acumula.
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: 10.5 })).toThrow(
      InvalidPaymentRequestError,
    );
  });

  it('rechaza un importe no positivo', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: 0 })).toThrow();
    expect(() => validatePaymentRequest({ ...REQUEST, amountCents: -100 })).toThrow();
  });

  it('rechaza un customerId invalido', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, customerId: 0 })).toThrow();
    expect(() => validatePaymentRequest({ ...REQUEST, customerId: 1.5 })).toThrow();
  });

  it('rechaza una moneda que no es ISO 4217', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, currency: 'DOLAR' })).toThrow(/ISO 4217/);
    expect(() => validatePaymentRequest({ ...REQUEST, currency: 'US' })).toThrow();
  });

  it('rechaza un providerReference vacio', () => {
    expect(() => validatePaymentRequest({ ...REQUEST, providerReference: '   ' })).toThrow();
  });

  it('el error identifica el campo que fallo', () => {
    try {
      validatePaymentRequest({ ...REQUEST, amountCents: -1 });
      expect.unreachable('deberia lanzar');
    } catch (error) {
      expect((error as InvalidPaymentRequestError).field).toBe('amountCents');
    }
  });
});

describe('dominio: huella del payload', () => {
  it('es estable para la misma peticion', () => {
    expect(paymentFingerprint(REQUEST)).toBe(paymentFingerprint({ ...REQUEST }));
  });

  it('no depende del orden de las propiedades', () => {
    const reordered = {
      providerReference: REQUEST.providerReference,
      currency: REQUEST.currency,
      amountCents: REQUEST.amountCents,
      customerId: REQUEST.customerId,
    };
    expect(paymentFingerprint(reordered)).toBe(paymentFingerprint(REQUEST));
  });

  it('cambia si cambia el importe', () => {
    expect(paymentFingerprint({ ...REQUEST, amountCents: 12501 })).not.toBe(
      paymentFingerprint(REQUEST),
    );
  });

  it('cambia si cambia el cliente', () => {
    expect(paymentFingerprint({ ...REQUEST, customerId: 2 })).not.toBe(paymentFingerprint(REQUEST));
  });

  it('distingue campos con el mismo valor en posiciones distintas', () => {
    // Sin separadores, "ab" + "c" y "a" + "bc" colisionarian.
    const a = { ...REQUEST, customerId: 1, amountCents: 23 };
    const b = { ...REQUEST, customerId: 12, amountCents: 3 };
    expect(paymentFingerprint(a)).not.toBe(paymentFingerprint(b));
  });
});

describe('dominio: clave derivada', () => {
  it('es determinista', () => {
    expect(deriveIdempotencyKey(1, 'pi_123', 5000)).toBe(deriveIdempotencyKey(1, 'pi_123', 5000));
  });

  it('cambia si cambia el importe', () => {
    expect(deriveIdempotencyKey(1, 'pi_123', 5000)).not.toBe(
      deriveIdempotencyKey(1, 'pi_123', 5001),
    );
  });

  it('cambia si cambia la referencia del proveedor', () => {
    expect(deriveIdempotencyKey(1, 'pi_123', 5000)).not.toBe(
      deriveIdempotencyKey(1, 'pi_124', 5000),
    );
  });

  it('produce una clave con el formato valido', () => {
    const key = deriveIdempotencyKey(1, 'pi_123', 5000);
    expect(isValidIdempotencyKey(key)).toBe(true);
  });

  it('no expone datos del negocio en la clave', () => {
    // La clave puede acabar en logs: no debe contener el importe ni el id.
    const key = deriveIdempotencyKey(42, 'pi_charge_secreto', 999999);
    expect(key).not.toContain('42');
    expect(key).not.toContain('999999');
    expect(key).not.toContain('secreto');
  });
});

describe('dominio: error de conflicto', () => {
  it('conserva el contexto del conflicto', () => {
    const error = new IdempotencyConflictError('idem_x', 'fp_anterior', 'fp_actual');
    expect(error.key).toBe('idem_x');
    expect(error.previousFingerprint).toBe('fp_anterior');
    expect(error.currentFingerprint).toBe('fp_actual');
    expect(error.message).toContain('idem_x');
  });

  it('explica que cada operacion necesita su propia clave', () => {
    const error = new IdempotencyConflictError('idem_x', 'a', 'b');
    expect(error.message).toContain('propia clave');
  });
});
