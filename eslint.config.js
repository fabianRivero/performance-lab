import js from '@eslint/js';
import globals from 'globals';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

export default [
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'playwright-report/**',
      'test-results/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
      parserOptions: {
        // tsconfig.eslint.json, no tsconfig.json: el tsconfig principal no
        // incluye scripts/ y ESLint no puede parsear un archivo que su
        // project reference no cubre.
        project: './tsconfig.eslint.json',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,

      // Sin `any` explicito: el plan exige tipado estricto end-to-end.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-non-null-assertion': 'warn',

      // Nombres de dominio explicitos.
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',
    },
  },
  {
    // Los scripts de CLI y el servidor necesitan imprimir: el reporte del
    // benchmark ES la salida del comando. Sin esta excepcion, la regla
    // no-console generaria decenas de warnings que hay que silenciar uno
    // por uno, y eso empuja a deshabilitarla en bloque.
    //
    // El patron cubre toda la capa de infraestructura porque los scripts de
    // base de datos (migrate, seed) reportan su progreso igual que los
    // scripts de CLI: son la salida de un comando, no logs de aplicacion.
    files: ['scripts/**/*.ts', 'src/main.ts', 'src/infrastructure/persistence/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // En los tests, un console.log es la forma de reportar un dato
    // diagnostico que no cabe en el nombre del test.
    files: ['tests/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Los scripts de CLI corren en Node: necesitan los globals de Node
    // (process, console, Buffer). El bloque anterior solo los eximia de la
    // regla no-console, pero no declaraba el entorno, y por eso la regla
    // no-undef los marcaba.
    files: ['scripts/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
];
