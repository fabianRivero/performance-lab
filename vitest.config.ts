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
      // La cobertura mide el DOMINIO, no todo src/.
      //
      // Razon: el dominio es la logica de negocio, y ahi la cobertura alta
      // demuestra correctitud. La infraestructura (adaptadores de Postgres,
      // Redis, HTTP) se verifica con tests de INTEGRACION contra sistemas
      // reales, y medirla por lineas ejecutadas no aporta nada: un
      // adaptador cubierto al 90% puede estar mal.
      //
      // Los modulos (src/modules) tampoco se miden aqui: sus mecanismos
      // naive/optimizado se comparan entre si en los tests de integracion,
      // donde lo que cuenta es que produzcan el mismo resultado logico.
      include: ['src/domain/**'],
      thresholds: {
        // El dominio es codigo de logica de negocio con invariantes explicitas,
        // asi que un umbral alto es realista y significativo. Se sube en cada
        // revision, nunca desde un 100 ficticio.
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
  },
});
