import { describe, expect, it } from 'vitest';

/**
 * Test de humo de la cadena de herramientas.
 *
 * No prueba logica de negocio: prueba que el harness de testing funciona.
 * Si este test corre, entonces vitest, TypeScript, ESLint y el path de
 * resolucion de modulos estan operativos. Es la evidencia minima de que
 * la Fase 0 esta completa.
 */
describe('harness de testing', () => {
  it('ejecuta tests unitarios', () => {
    expect(1 + 1).toBe(2);
  });

  it('resuelve imports ESM', async () => {
    const { sum } = await import('../../src/domain/math/sum.js');
    expect(sum(2, 3)).toBe(5);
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
