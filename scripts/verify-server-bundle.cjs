#!/usr/bin/env node
/**
 * Verifies that the built server bundle (`dist/server.cjs`) can be loaded by Node.
 *
 * The bundle marks npm packages as external, so every package it requires at load
 * time must be installed in `taxshield-ledger-oss/node_modules`. Without this check,
 * `pnpm build` succeeds and `pnpm start` fails with "Cannot find module ...".
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_BUNDLE = path.resolve(__dirname, '..', 'dist', 'server.cjs');
const SUCCESS_MARKER = 'BUNDLE_LOAD_OK';

/**
 * Loads the bundle in a child Node process with NODE_ENV=test (so the server does
 * not start or connect to the database) and checks for the createServerApp export.
 * @param {string} [bundlePath]
 * @param {{ nodePath?: string, timeoutMs?: number }} [options]
 * @returns {{ ok: boolean, message: string, output: string }}
 */
function verifyServerBundle(bundlePath = DEFAULT_BUNDLE, options = {}) {
  if (!fs.existsSync(bundlePath)) {
    return {
      ok: false,
      message: `Built server bundle not found: ${bundlePath}. Run "pnpm build" first.`,
      output: '',
    };
  }

  const nodePath = options.nodePath || process.execPath;
  const timeoutMs = options.timeoutMs || 30000;
  const probe = [
    `const mod = require(${JSON.stringify(bundlePath)});`,
    `if (!mod || typeof mod.createServerApp !== 'function') {`,
    `  console.error('Bundle does not export createServerApp');`,
    `  process.exit(3);`,
    `}`,
    `console.log(${JSON.stringify(SUCCESS_MARKER)});`,
  ].join('\n');

  const result = spawnSync(nodePath, ['-e', probe], {
    cwd: path.dirname(path.dirname(bundlePath)),
    env: { ...process.env, NODE_ENV: 'test' },
    encoding: 'utf8',
    timeout: timeoutMs,
  });

  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.error) {
    return { ok: false, message: `Could not run Node to verify the server bundle: ${result.error.message}`, output };
  }
  if (result.status === 0 && (result.stdout || '').includes(SUCCESS_MARKER)) {
    return { ok: true, message: 'Server bundle loads and exports createServerApp.', output };
  }

  return {
    ok: false,
    message: `The built server bundle failed to load (exit ${result.status}). Add the missing package to taxshield-ledger-oss dependencies or bundle it.\n${output}`,
    output,
  };
}

if (require.main === module) {
  const report = verifyServerBundle();
  if (!report.ok) {
    console.error(report.message);
    process.exit(1);
  }
  console.log(`✓ ${report.message}`);
}

module.exports = { verifyServerBundle };
