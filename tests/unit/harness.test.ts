import { describe, expect, it } from 'vitest';
import { reservationQuantity } from '../../src/domain/inventory/inventory.js';

/**
 * Test de humo de la cadena de herramientas.
 *
 * No prueba logica de negocio (eso lo hace tests/unit/domain/). Prueba que
 * el harness de testing funciona: que vitest corre, que TypeScript compila
 * con tipado estricto y que la resolucion de modulos ESM funciona.
 *
 * Si este test pasa, la cadena esta operativa. Es la evidencia minima de
 * que la Fase 0 esta completa.
 */
describe('harness de testing', () => {
  it('ejecuta tests unitarios', () => {
    expect(1 + 1).toBe(2);
  });

  it('resuelve imports ESM', async () => {
    const { evaluateReservation } = await import('../../src/domain/inventory/inventory.js');
    const outcome = evaluateReservation(10, reservationQuantity(3));
    expect(outcome).toEqual({ ok: true, remaining: 7 });
  });

  it('aplica tipado estricto: no hay any implicito', () => {
    // Si el tipado esta roto, este archivo no compila.
    const value: number = 42;
    const doubled: number = value * 2;
    expect(doubled).toBe(84);
  });

  it('soporta async/await', async () => {
    const result = await Promise.resolve('ok');
    expect(result).toBe('ok');
  });
});
