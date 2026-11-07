import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Módulos del benchmark: unitarios puros, sin I/O.
    environment: 'node',
    include: ['tests/unit/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: 'coverage',
      // El dominio es donde la cobertura debe ser alta: la logica de negocio
      // es lo que demuestra correctitud, no la infraestructura.
      include: ['src/domain/**', 'src/use-cases/**', 'src/modules/**'],
      thresholds: {
        // Se sube en cada revision. Empezar en el valor real, no en 100 ficticio.
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
  },
});
