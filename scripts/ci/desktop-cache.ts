import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { assertValidNamespace, runCacheCli, type CacheNamespace } from './r2-cache.ts';

export function desktopCache(namespace: CacheNamespace, platform = process.platform, arch = process.arch,
  home = homedir(), env = process.env) {
  // All candidates are native builds. macos-15 and macos-26 share the same deployment target.
  const target = `${platform}-${arch}`;
  const files = namespace === 'media' ? ['desktop/scripts/media.sh', 'desktop/scripts/MEDIA.txt']
    : namespace === 'npm' ? ['package-lock.json', 'desktop/package-lock.json'] : ['desktop/package-lock.json'];
  const digest = createHash('sha256');
  for (const file of files) digest.update(createHash('sha256').update(readFileSync(file)).digest());
  const key = `${target}-${digest.digest('hex')}`;
  if (namespace === 'media') return { key, baseDir: '.', paths: ['desktop/.media', 'desktop/media.sha256'] };
  if (namespace === 'npm') {
    // Never archive npm logs, configuration or other caches from the runner.
    if (!env.RUNNER_TEMP) throw new Error('Missing RUNNER_TEMP');
    return { key, baseDir: join(env.RUNNER_TEMP, 'opentv-npm'), paths: ['_cacache'] };
  }
  const baseDir = platform === 'win32' ? env.LOCALAPPDATA
    : platform === 'darwin' ? join(home, 'Library', 'Caches') : env.XDG_CACHE_HOME || join(home, '.cache');
  if (!baseDir) throw new Error('Missing LOCALAPPDATA');
  const paths = platform === 'win32' ? ['electron/Cache', 'electron-builder/Cache'] : ['electron', 'electron-builder'];
  return { key, baseDir, paths };
}

export function cachePathsToSave(namespace: CacheNamespace, platform = process.platform,
  layout = desktopCache(namespace, platform)) {
  return layout.paths.filter(path => {
    if (existsSync(join(layout.baseDir, path))) return true;
    // Some Mac toolchains can finish packaging without downloading builder helpers.
    if (namespace === 'electron' && platform === 'darwin' && path === 'electron-builder') return false;
    throw new Error(`Missing cache path: ${path}`);
  });
}

if (import.meta.main) {
  const [command, name] = process.argv.slice(2);
  const namespace = assertValidNamespace(name);
  const layout = desktopCache(namespace);
  const { key, baseDir } = layout;
  const args = [command, '--channel', 'release', '--namespace', namespace, '--key', key, '--base-dir', baseDir];
  if (command === 'save') {
    if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY ||
        !process.env.R2_CACHE_BUCKET || !process.env.R2_CACHE_ENDPOINT) throw new Error('Missing R2 cache write configuration');
    for (const path of cachePathsToSave(namespace, process.platform, layout)) {
      args.push('--path', path);
    }
    args.push('--strict');
  }
  await runCacheCli(args);
}
