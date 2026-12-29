import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const deployWorkflow = fs.readFileSync(
  path.join(repoRoot, 'taxshield-ledger-oss/.github/workflows/deploy.yml'),
  'utf8'
);

describe('Deploy workflow migration policy (H9)', () => {
  it('runs prisma migrate deploy directly in production', () => {
    expect(deployWorkflow).toContain('pnpm exec prisma migrate deploy');
  });

  it('never marks migrations as applied automatically on failure', () => {
    expect(deployWorkflow).not.toContain('migrate resolve --applied');
    expect(deployWorkflow).not.toContain('Baselining existing migrations');
  });
});
