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
      reporter: ['text', 'json', 'html'],
      reportsDirectory: 'coverage/integration',
      enabled: false,
    },
  },
});
