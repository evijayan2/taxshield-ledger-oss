import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ossPrisma = path.join(repoRoot, 'taxshield-ledger-oss/prisma');
const corePrisma = path.join(repoRoot, 'taxshield-ledger-core/prisma');

function listMigrations(dir: string): string[] {
  return fs
    .readdirSync(path.join(dir, 'migrations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

describe('Prisma schema and migration drift check', () => {
  it('keeps core and OSS schema.prisma files identical', () => {
    const ossSchema = fs.readFileSync(path.join(ossPrisma, 'schema.prisma'), 'utf8');
    const coreSchema = fs.readFileSync(path.join(corePrisma, 'schema.prisma'), 'utf8');
    expect(coreSchema).toBe(ossSchema);
  });

  it('keeps core and OSS migration directories identical', () => {
    const ossMigrations = listMigrations(ossPrisma);
    const coreMigrations = listMigrations(corePrisma);
    expect(coreMigrations).toEqual(ossMigrations);

    for (const name of ossMigrations) {
      const ossSql = fs.readFileSync(path.join(ossPrisma, 'migrations', name, 'migration.sql'), 'utf8');
      const coreSql = fs.readFileSync(path.join(corePrisma, 'migrations', name, 'migration.sql'), 'utf8');
      expect(coreSql, `migration ${name} drifted`).toBe(ossSql);
    }
  });
});
