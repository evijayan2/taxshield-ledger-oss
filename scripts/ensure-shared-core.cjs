#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// Immutable shared-core revision used by builds when no local checkout exists.
const PINNED_SHARED_CORE_COMMIT = 'c7fec6a516e4175c77d2dcddefecd16025bbaaaf'; // 2026-12-29: track lockfiles, session binding
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Resolves the shared-core commit SHA. If SHARED_CORE_COMMIT env var or commit option
 * is provided, uses that exact SHA. Otherwise returns null, which means "use latest main branch".
 * @param {object} [options]
 * @param {string} [options.commit]
 * @param {Record<string, string | undefined>} [options.env]
 * @returns {string | null}
 */
function resolvePinnedCommit(options = {}) {
  const env = options.env || process.env;
  const raw = options.commit || env.SHARED_CORE_COMMIT;
  if (!raw) {
    return null; // No pinned commit → use latest main branch
  }
  const commit = String(raw).trim().toLowerCase();
  if (!COMMIT_SHA_PATTERN.test(commit)) {
    throw new Error('SHARED_CORE_COMMIT must be a full 40-character commit SHA (branch names are not allowed).');
  }
  return commit;
}

/**
 * Runs one git step through safe execFileSync or the injected command runner.
 */
function runGitStep(args, command, useSafeExecFile, runCommand) {
  if (useSafeExecFile) {
    execFileSync('git', args, { stdio: 'inherit' });
  } else {
    runCommand(command);
  }
}

/**
 * Fetches and checks out an exact commit SHA (or latest main branch) into targetDir.
 * @param {string} targetDir
 * @param {string} repoUrl
 * @param {string | null} commit
 * @param {(cmd: string) => void} runCommand
 * @param {(p: string) => boolean} fileExists
 * @param {boolean} useSafeExecFile
 * @returns {string | null}
 */
function cloneInto(targetDir, repoUrl, commit, runCommand, fileExists, useSafeExecFile) {
  const steps = [
    { args: ['init', targetDir], command: `git init "${targetDir}"` },
    {
      args: ['-C', targetDir, 'remote', 'add', 'origin', repoUrl],
      command: `git -C "${targetDir}" remote add origin "${repoUrl}"`,
    },
  ];
  if (commit) {
    steps.push(
      { args: ['-C', targetDir, 'fetch', '--depth', '1', 'origin', commit], command: `git -C "${targetDir}" fetch --depth 1 origin "${commit}"` },
      { args: ['-C', targetDir, 'checkout', '--detach', 'FETCH_HEAD'], command: `git -C "${targetDir}" checkout --detach FETCH_HEAD` },
    );
  } else {
    // No pinned SHA: fetch latest main branch
    steps.push(
      { args: ['-C', targetDir, 'fetch', '--depth', '1', 'origin', 'main'], command: `git -C "${targetDir}" fetch --depth 1 origin main` },
      { args: ['-C', targetDir, 'checkout', '--detach', 'FETCH_HEAD'], command: `git -C "${targetDir}" checkout --detach FETCH_HEAD` },
    );
  }
  try {
    for (const step of steps) {
      runGitStep(step.args, step.command, useSafeExecFile, runCommand);
    }
    return fileExists(path.join(targetDir, 'src/index.ts')) ? targetDir : null;
  } catch {
    return null;
  }
}

/**
 * Links the project's node_modules into shared-core when shared-core has none.
 * Shared-core files are loaded directly, so Node must resolve their packages.
 * @param {string} rootDir
 * @param {string} location
 * @param {(p: string) => boolean} fileExists
 * @param {(target: string, p: string, type?: string) => void} symlinkSync
 */
function linkSharedCoreNodeModules(rootDir, location, fileExists, symlinkSync) {
  try {
    const sourceNodeModules = path.join(rootDir, 'node_modules');
    const targetNodeModules = path.join(location, 'node_modules');
    if (fileExists(sourceNodeModules) && !fileExists(targetNodeModules)) {
      symlinkSync(sourceNodeModules, targetNodeModules, 'junction');
    }
  } catch {
    // Best-effort symlink fallback
  }
}

/**
 * Creates a `shared-core` symlink in the OSS root pointing to the resolved core location.
 * This is needed because vite.config.ts looks for ../shared-core or ./shared-core,
 * but the actual repo is named taxshield-ledger-core.
 * @param {string} rootDir
 * @param {string} coreLocation
 * @param {(p: string) => boolean} fileExists
 * @param {(target: string, p: string, type?: string) => void} symlinkSync
 */
function linkSharedCoreAlias(rootDir, coreLocation, fileExists, symlinkSync) {
  const aliasCandidates = [
    path.resolve(rootDir, '..', 'shared-core'),
    path.resolve(rootDir, 'shared-core'),
  ];
  for (const aliasPath of aliasCandidates) {
    try {
      if (!fileExists(aliasPath)) {
        symlinkSync(coreLocation, aliasPath, 'junction');
      }
    } catch {
      // Best-effort; may already exist
    }
  }
}

/**
 * Resolves or pins the shared-core repository location for build environments.
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {string} [options.parentSharedCore]
 * @param {string} [options.localSharedCore]
 * @param {string} [options.repoUrl]
 * @param {string} [options.commit]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {(p: string) => boolean} [options.fileExists]
 * @param {(cmd: string) => void} [options.runCommand]
 * @param {(target: string, p: string, type?: string) => void} [options.symlinkSync]
 * @returns {{ status: 'found' | 'cloned', location: string, source: 'parent' | 'local', commit?: string }}
 */
function ensureSharedCore(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const parentSharedCore = options.parentSharedCore || path.resolve(rootDir, '../taxshield-ledger-core');
  const localSharedCore = options.localSharedCore || path.resolve(rootDir, 'taxshield-ledger-core');
  const repoUrl = options.repoUrl || 'https://github.com/evijayan2/taxshield-ledger-core.git';
  const commit = resolvePinnedCommit(options);
  const fileExists = options.fileExists || ((filePath) => fs.existsSync(filePath));
  const useSafeExecFile = !options.runCommand;
  const runCommand = options.runCommand || (() => {});
  const symlinkSync = options.symlinkSync || ((target, p, type) => fs.symlinkSync(target, p, type));

  if (fileExists(path.join(parentSharedCore, 'src/index.ts'))) {
    linkSharedCoreNodeModules(rootDir, parentSharedCore, fileExists, symlinkSync);
    linkSharedCoreAlias(rootDir, parentSharedCore, fileExists, symlinkSync);
    return { status: 'found', location: parentSharedCore, source: 'parent' };
  }
  if (fileExists(path.join(localSharedCore, 'src/index.ts'))) {
    linkSharedCoreNodeModules(rootDir, localSharedCore, fileExists, symlinkSync);
    linkSharedCoreAlias(rootDir, localSharedCore, fileExists, symlinkSync);
    return { status: 'found', location: localSharedCore, source: 'local' };
  }

  const clonedTo =
    cloneInto(parentSharedCore, repoUrl, commit, runCommand, fileExists, useSafeExecFile) ||
    cloneInto(localSharedCore, repoUrl, commit, runCommand, fileExists, useSafeExecFile);

  if (!clonedTo) {
    throw new Error(`Unable to clone shared-core from ${repoUrl}${commit ? ` at commit ${commit}` : ' (latest main)'}`);
  }

  linkSharedCoreNodeModules(rootDir, clonedTo, fileExists, symlinkSync);
  linkSharedCoreAlias(rootDir, clonedTo, fileExists, symlinkSync);

  return {
    status: 'cloned',
    location: clonedTo,
    source: clonedTo === parentSharedCore ? 'parent' : 'local',
    commit,
  };
}

if (require.main === module) {
  try {
    const result = ensureSharedCore();
    const suffix = result.commit ? ` at ${result.commit}` : '';
    console.log(`[ensure-shared-core] Resolved shared-core at (${result.source}): ${result.location}${suffix}`);
    process.exit(0);
  } catch (err) {
    console.error('[ensure-shared-core] Failed to ensure shared-core:', err);
    process.exit(1);
  }
}

module.exports = { ensureSharedCore, resolvePinnedCommit, PINNED_SHARED_CORE_COMMIT };
