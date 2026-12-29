import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => {
  const isTest = mode === 'test' || Boolean(process.env.VITEST);

  const sharedCoreCandidates = [
    path.resolve(__dirname, '../shared-core'),
    path.resolve(__dirname, './shared-core'),
  ];
  const sharedCoreDir =
    sharedCoreCandidates.find((dir) => fs.existsSync(path.resolve(dir, 'src/index.ts'))) ||
    path.resolve(__dirname, '../shared-core');

  const aliases: Record<string, string> = {
    '@': path.resolve(__dirname, '.'),
    'taxshield-ledger-core/server': path.resolve(sharedCoreDir, 'src/server.ts'),
    'taxshield-ledger-core/types': path.resolve(sharedCoreDir, 'src/types.ts'),
    'taxshield-ledger-core/fixtures': path.resolve(sharedCoreDir, 'prisma/fixtures/index.ts'),
    'taxshield-ledger-core': path.resolve(sharedCoreDir, 'src/index.ts'),
    'tesseract.js': path.resolve(__dirname, 'node_modules/tesseract.js'),
    jspdf: path.resolve(__dirname, 'node_modules/jspdf'),
    crypto: path.resolve(sharedCoreDir, 'src/lib/browserCryptoPolyfill.ts'),
    'node:crypto': path.resolve(sharedCoreDir, 'src/lib/browserCryptoPolyfill.ts'),
  };

  // In client/browser build, stub Prisma to prevent invalid ESM references to .prisma/client/index-browser
  if (!isTest) {
    const browserStub = path.resolve(__dirname, 'src/lib/prismaBrowserStub.ts');
    aliases['@prisma/client'] = browserStub;
    aliases['.prisma/client/index-browser'] = browserStub;
    aliases[path.resolve(__dirname, 'src/lib/prisma.ts')] = browserStub;
    aliases[path.resolve(sharedCoreDir, 'src/lib/prisma.ts')] = browserStub;
  }

  return {
    define: {
      'process.env': {},
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: aliases,
    },
    test: {
      setupFiles: [path.resolve(__dirname, 'tests/setupEnv.ts')],
    },
    optimizeDeps: {
      exclude: ['taxshield-ledger-core'],
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
