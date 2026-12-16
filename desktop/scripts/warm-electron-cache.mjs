import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'electron-builder';
import { desktopCache } from '../../scripts/ci/desktop-cache.ts';
import electron from 'electron/package.json' with { type: 'json' };
import checksums from 'electron/checksums.json' with { type: 'json' };

// Exercise the same native download paths as packaging, including NSIS on Windows.
// A disposable app avoids the product build, media hooks and signing credentials.
const projectDir = mkdtempSync(join(tmpdir(), 'opentv-warm-'));
try {
  const target = { win32: { win: ['nsis'] }, darwin: { mac: ['dmg'] }, linux: { linux: ['AppImage'] } }[process.platform];
  if (!target) throw new Error('Unsupported packaging host');
  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({
    name: 'opentv-cache', version: '1.0.0', author: 'OpenTV <maintainers@opentv.dev>', description: 'Cache warmup',
    homepage: 'https://github.com/nexu-io/opendesign-tv',
  }));
  writeFileSync(join(projectDir, 'index.js'), 'process.exit(0)');
  await build({
    projectDir, ...target, publish: 'never',
    config: { electronVersion: electron.version, npmRebuild: false, mac: { identity: null, notarize: false } },
  });
  // electron-builder reads this file on cache hits to avoid downloading SHASUMS256.txt again.
  const { baseDir, paths } = desktopCache('electron');
  const zip = `electron-v${electron.version}-${process.platform}-${process.arch}.zip`;
  if (!checksums[zip]) throw new Error(`Missing pinned digest for ${zip}`);
  writeFileSync(join(baseDir, paths[0], `SHASUMS256.txt-${electron.version}`), `${checksums[zip]}  ${zip}\n`);
} finally {
  rmSync(projectDir, { recursive: true, force: true });
}
