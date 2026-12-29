import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { ensureSharedCore, PINNED_SHARED_CORE_COMMIT } = require('../../scripts/ensure-shared-core.cjs');

const TEST_SHA = '1111111111111111111111111111111111111111';

function mockCloneRunner() {
  const hasCloned = { value: false };
  const fileExists = vi.fn((filePath: string) => {
    return filePath.endsWith(path.join('shared-core', 'src/index.ts')) && hasCloned.value;
  });
  const runCommand = vi.fn((_cmd: string) => {
    hasCloned.value = true;
  });
  return { fileExists, runCommand };
}

describe('ensureSharedCore pinned revision', () => {
  it('uses a full pinned commit SHA by default', () => {
    expect(PINNED_SHARED_CORE_COMMIT).toMatch(/^[0-9a-f]{40}$/);
  });

  it('detects existing shared-core in parent directory without cloning', () => {
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    const mockFileExists = vi.fn((filePath: string) => filePath === path.join(parentPath, 'src/index.ts'));
    const mockRunCommand = vi.fn();

    const result = ensureSharedCore({
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: {},
      fileExists: mockFileExists,
      runCommand: mockRunCommand,
    });

    expect(result.status).toBe('found');
    expect(result.location).toBe(parentPath);
    expect(mockRunCommand).not.toHaveBeenCalled();
  });

  it('detects existing shared-core in local directory if parent is absent', () => {
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    const mockFileExists = vi.fn((filePath: string) => filePath === path.join(localPath, 'src/index.ts'));
    const mockRunCommand = vi.fn();

    const result = ensureSharedCore({
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: {},
      fileExists: mockFileExists,
      runCommand: mockRunCommand,
    });

    expect(result.status).toBe('found');
    expect(result.location).toBe(localPath);
    expect(mockRunCommand).not.toHaveBeenCalled();
  });

  it('fetches the pinned commit SHA instead of a branch', () => {
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    const { fileExists, runCommand } = mockCloneRunner();

    const result = ensureSharedCore({
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: { VERCEL_GIT_COMMIT_REF: 'main', SHARED_CORE_COMMIT: TEST_SHA },
      fileExists,
      runCommand,
    });

    expect(result.status).toBe('cloned');
    expect(result.location).toBe(parentPath);
    expect(result.commit).toBe(TEST_SHA);
    const commands = runCommand.mock.calls.map((call) => String(call[0]));
    expect(commands.some((cmd) => cmd.includes(`fetch --depth 1 origin "${TEST_SHA}"`))).toBe(true);
    expect(commands.some((cmd) => cmd.includes('checkout --detach FETCH_HEAD'))).toBe(true);
    expect(commands.some((cmd) => cmd.includes('--branch'))).toBe(false);
  });

  it('rejects a branch name or short ref instead of cloning a moving branch', () => {
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');

    expect(() =>
      ensureSharedCore({
        parentSharedCore: parentPath,
        localSharedCore: localPath,
        env: { SHARED_CORE_COMMIT: 'fix/prod-readiness-blockers' },
        fileExists: () => false,
        runCommand: vi.fn(),
      })
    ).toThrow(/40-character commit SHA/);
  });

  it('falls back to local clone when parent directory clone throws an error', () => {
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    let localCloned = false;
    const mockFileExists = vi.fn((filePath: string) => {
      return filePath === path.join(localPath, 'src/index.ts') && localCloned;
    });
    const mockRunCommand = vi.fn((cmd: string) => {
      if (cmd.includes(parentPath)) throw new Error('Permission denied on parent directory');
      localCloned = true;
    });

    const result = ensureSharedCore({
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: { SHARED_CORE_COMMIT: TEST_SHA },
      fileExists: mockFileExists,
      runCommand: mockRunCommand,
    });

    expect(result.status).toBe('cloned');
    expect(result.location).toBe(localPath);
    expect(result.source).toBe('local');
  });

  it('symlinks node_modules after cloning when target node_modules is missing', () => {
    const rootPath = path.resolve('/mock/workspace/taxshield-ledger-oss');
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    const { fileExists: baseFileExists, runCommand } = mockCloneRunner();
    const mockFileExists = vi.fn((filePath: string) => {
      if (filePath === path.join(rootPath, 'node_modules')) return true;
      if (filePath === path.join(parentPath, 'node_modules')) return false;
      return baseFileExists(filePath);
    });
    const mockSymlinkSync = vi.fn();

    const result = ensureSharedCore({
      rootDir: rootPath,
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: { SHARED_CORE_COMMIT: TEST_SHA },
      fileExists: mockFileExists,
      runCommand,
      symlinkSync: mockSymlinkSync,
    });

    expect(result.status).toBe('cloned');
    expect(mockSymlinkSync).toHaveBeenCalledWith(
      path.join(rootPath, 'node_modules'),
      path.join(parentPath, 'node_modules'),
      'junction'
    );
  });

  it('links node_modules into shared-core when it already exists (post-install run)', () => {
    const rootPath = path.resolve('/mock/workspace/taxshield-ledger-oss');
    const parentPath = path.resolve('/mock/workspace/shared-core');
    const localPath = path.resolve('/mock/workspace/taxshield-ledger-oss/shared-core');
    const mockFileExists = vi.fn((filePath: string) => {
      if (filePath === path.join(parentPath, 'src/index.ts')) return true;
      if (filePath === path.join(rootPath, 'node_modules')) return true;
      return false;
    });
    const mockSymlinkSync = vi.fn();

    const result = ensureSharedCore({
      rootDir: rootPath,
      parentSharedCore: parentPath,
      localSharedCore: localPath,
      env: {},
      fileExists: mockFileExists,
      runCommand: vi.fn(),
      symlinkSync: mockSymlinkSync,
    });

    expect(result.status).toBe('found');
    expect(mockSymlinkSync).toHaveBeenCalledWith(
      path.join(rootPath, 'node_modules'),
      path.join(parentPath, 'node_modules'),
      'junction'
    );
  });

  it('clones and checks out the exact pinned commit from a real git repository', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-core-pin-'));
    try {
      const remote = path.join(workspace, 'remote');
      fs.mkdirSync(path.join(remote, 'src'), { recursive: true });
      execFileSync('git', ['init', remote]);
      execFileSync('git', ['-C', remote, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', remote, 'config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(remote, 'src/index.ts'), 'export const version = 1;\n');
      execFileSync('git', ['-C', remote, 'add', '.']);
      execFileSync('git', ['-C', remote, 'commit', '-m', 'v1']);
      const pinned = execFileSync('git', ['-C', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(remote, 'src/index.ts'), 'export const version = 2;\n');
      execFileSync('git', ['-C', remote, 'add', '.']);
      execFileSync('git', ['-C', remote, 'commit', '-m', 'v2']);

      const rootDir = path.join(workspace, 'oss');
      const parentPath = path.join(workspace, 'shared-core');
      const result = ensureSharedCore({
        rootDir,
        parentSharedCore: parentPath,
        localSharedCore: path.join(rootDir, 'shared-core'),
        repoUrl: remote,
        commit: pinned,
        env: {},
      });

      expect(result.status).toBe('cloned');
      expect(result.commit).toBe(pinned);
      expect(fs.readFileSync(path.join(parentPath, 'src/index.ts'), 'utf8')).toContain('version = 1');
      const head = execFileSync('git', ['-C', parentPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      expect(head).toBe(pinned);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
