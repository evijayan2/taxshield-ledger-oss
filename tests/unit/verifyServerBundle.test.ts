import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { verifyServerBundle } = require('../../scripts/verify-server-bundle.cjs');

const tempDirs: string[] = [];

function writeBundle(source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-check-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'server.cjs');
  fs.writeFileSync(file, source, 'utf8');
  return file;
}

describe('verifyServerBundle helper', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes when the bundle loads and exports createServerApp', () => {
    const bundle = writeBundle('module.exports = { createServerApp: () => function app() {} };');

    const result = verifyServerBundle(bundle);

    expect(result.ok).toBe(true);
    expect(result.message).toContain('createServerApp');
  });

  it('fails and names the missing module when an external dependency is not installed', () => {
    const bundle = writeBundle("require('definitely-missing-package-for-bundle-check'); module.exports = {};");

    const result = verifyServerBundle(bundle);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('definitely-missing-package-for-bundle-check');
  });

  it('fails when the bundle does not export createServerApp', () => {
    const bundle = writeBundle('module.exports = {};');

    const result = verifyServerBundle(bundle);

    expect(result.ok).toBe(false);
    expect(result.message).toContain('createServerApp');
  });

  it('fails when the bundle file does not exist', () => {
    const result = verifyServerBundle('/tmp/does-not-exist-server-bundle/server.cjs');

    expect(result.ok).toBe(false);
    expect(result.message).toContain('not found');
  });
});
