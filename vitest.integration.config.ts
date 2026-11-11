import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integracion: necesita Postgres/Redis reales via Testcontainers.
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Los tests de integracion dependen de contenedores: corren en serie para
    // no abrir varios Postgres a la vez.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: 'coverage/integration',
      // La cobertura de los MODULOS se mide aca, no en los unitarios: sus
      // mecanismos (naive, optimizado, condicional) se comparan entre si
      // contra Postgres y Redis reales. Lo que se verifica es que produzcan
      // el mismo resultado logico, no cuantas lineas se ejecutaron.
      include: ['src/modules/**'],
      // Sin umbral aca: la cobertura de codigo de integracion con stubs de
      // base de datos es una metrica sin sentido. El gate de calidad de los
      // modulos es el benchmark con su baseline, no un porcentaje.
    },
  },
});
