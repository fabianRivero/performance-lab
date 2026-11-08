import { describe, expect, it } from 'vitest';
import {
  evaluateReservation,
  reservationQuantity,
  InventoryError,
} from '../../../src/domain/inventory/inventory.js';

/**
 * Tests del dominio de inventario.
 *
 * El dominio es puro: no importa pg, ni Redis, ni Node. Eso permite
 * testearlo sin base de datos, que es exactamente lo que permite el
 * benchmark del M2 comparar dos implementaciones de persistencia
 * verificando que producen el mismo resultado logico.
 */

describe('dominio: cantidad reservable', () => {
  it('acepta un entero positivo', () => {
    expect(reservationQuantity(1)).toBe(1);
    expect(reservationQuantity(10)).toBe(10);
  });

  it('rechaza cero, negativos y no-enteros', () => {
    expect(() => reservationQuantity(0)).toThrow(RangeError);
    expect(() => reservationQuantity(-1)).toThrow(RangeError);
    expect(() => reservationQuantity(1.5)).toThrow(RangeError);
    expect(() => reservationQuantity(Number.NaN)).toThrow(RangeError);
  });

  it('el mensaje de error dice que se espera y que se recibio', () => {
    // Un error util dice cual era la invariante y cual fue el valor.
    expect(() => reservationQuantity(0)).toThrow(/entero >= 1/);
    expect(() => reservationQuantity(-3)).toThrow(/-3/);
  });
});

describe('dominio: evaluacion de reserva', () => {
  const one = reservationQuantity(1);
  const three = reservationQuantity(3);

  it('aprueba si hay stock suficiente', () => {
    const outcome = evaluateReservation(10, three);
    expect(outcome).toEqual({ ok: true, remaining: 7 });
  });

  it('rechaza si no hay stock suficiente', () => {
    const outcome = evaluateReservation(2, three);
    expect(outcome).toEqual({ ok: false, reason: 'insufficient_stock', available: 2 });
  });

  it('permite reservar exactamente todo el stock disponible', () => {
    const outcome = evaluateReservation(3, three);
    expect(outcome).toEqual({ ok: true, remaining: 0 });
  });

  it('rechaza con stock cero', () => {
    const outcome = evaluateReservation(0, one);
    expect(outcome.ok).toBe(false);
  });
});

describe('dominio: error de inventario', () => {
  it('conserva el contexto del fallo', () => {
    const error = new InventoryError(42, 5, 2);
    expect(error.productId).toBe(42);
    expect(error.attempted).toBe(5);
    expect(error.available).toBe(2);
    expect(error.message).toContain('42');
    expect(error.message).toContain('5');
    expect(error.message).toContain('2');
  });

  it('es un Error que se puede capturar por tipo', () => {
    expect(new InventoryError(1, 2, 0)).toBeInstanceOf(Error);
  });
});
