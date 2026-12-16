import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopCache } from '../../scripts/ci/desktop-cache.ts';

// Keep platform selection testable without installing desktop dependencies or running the packager.
export function warmupOptions(platform) {
  switch (platform) {
    case 'darwin':
      return { mac: ['dmg', 'zip'], config: { mac: { identity: null, notarize: false } } };
    case 'win32':
      return {
        win: ['nsis'],
        config: {
          win: { icon: join(import.meta.dirname, '../build/icon.png') },
          nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
        },
      };
    case 'linux':
      return { linux: ['AppImage'], config: {} };
    default:
      throw new Error('Unsupported packaging host');
  }
}

if (import.meta.main) {
  const { build } = await import('electron-builder');
  const { default: electron } = await import('electron/package.json', { with: { type: 'json' } });
  const { default: checksums } = await import('electron/checksums.json', { with: { type: 'json' } });
  const { config, ...target } = warmupOptions(process.platform);
  // Exercise the same native download paths as packaging, including NSIS on Windows.
  // A disposable app avoids the product build, media hooks and signing credentials.
  const projectDir = mkdtempSync(join(tmpdir(), 'opentv-warm-'));
  try {
    writeFileSync(join(projectDir, 'package.json'), JSON.stringify({
      name: 'opentv-cache', version: '1.0.0', author: 'OpenTV <maintainers@opentv.dev>', description: 'Cache warmup',
      homepage: 'https://github.com/nexu-io/opendesign-tv',
    }));
    writeFileSync(join(projectDir, 'index.js'), 'process.exit(0)');
    await build({
      projectDir, ...target, publish: 'never',
      config: { electronVersion: electron.version, npmRebuild: false, ...config },
    });
    // electron-builder reads this file on cache hits to avoid downloading SHASUMS256.txt again.
    const { baseDir, paths } = desktopCache('electron');
    const zip = `electron-v${electron.version}-${process.platform}-${process.arch}.zip`;
    if (!checksums[zip]) throw new Error(`Missing pinned digest for ${zip}`);
    writeFileSync(join(baseDir, paths[0], `SHASUMS256.txt-${electron.version}`), `${checksums[zip]}  ${zip}\n`);
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}
