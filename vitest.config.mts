// @license
// Copyright (c) 2025 Rljson
//
// Use of this source code is governed by terms that can be
// found in the LICENSE file in the root of this package.

/// <reference types="vitest" />

import { defineConfig } from 'vite';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  return {
    server: {
      fs: {
        allow: ['..'],
      },
    },
    test: {
      globals: true,
      environment: 'node',
      setupFiles: ['./test/setup/test-setup.ts'],
      include: ['**/test/**/*.spec.ts', '**/test/**/*.test.ts'],

      reporters: ['default'],
      // Type tests of the public types, and the type check of the tests that
      // use them: tsc over tsconfig.typecheck.json, which may include tests.
      typecheck: {
        enabled: true,
        tsconfig: './tsconfig.typecheck.json',
        include: ['test/**/*.test-d.ts'],
      },
      coverage: {
        enabled: true,
        provider: 'v8', // "istanbul" or "v8"
        reporter: ['text', 'json', 'html'],
        include: ['src/**/*.ts'],
        exclude: ['src/index.ts'],
        all: true,
        thresholds: {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        checkCoverage: true,
      },
    },
    define: {
      'import.meta.vitest': mode !== 'production',
    },
  };
});
