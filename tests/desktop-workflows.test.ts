import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import { cachePathsToSave, desktopCache } from '../scripts/ci/desktop-cache.ts';

function workflow(name: string) {
  return parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

const candidate = workflow('desktop-candidate');
const pkg = candidate.jobs.package;
const maintenance = workflow('cache-maintenance');
const release = workflow('desktop-release');
const sync = workflow('release-sync');
const skills = workflow('publish-skill-catalog');

test('live publishers select reviewed environments, previews use no environment and R2 keys never cross workflow_call', () => {
  for (const [jobs, name, environment] of [
    [release.jobs, 'release', 'desktop-production-release'],
    [sync.jobs, 'sync', 'desktop-production-release'],
    [skills.jobs, 'publish', 'skills-production-release'],
  ]) {
    assert.equal(jobs[name].needs, 'verify-environment');
    const gate = jobs['verify-environment'];
    assert.equal(gate.uses, './.github/workflows/verify-release-environment.yml');
    assert.equal(gate.with.environment, jobs[name].environment);
    for (const dry_run of [true, false]) {
      const github = { event: { inputs: { dry_run: String(dry_run) } } };
      assert.equal(runInNewContext(jobs[name].environment.slice(3, -2), { inputs: { dry_run }, github }), dry_run ? '' : environment);
    }
  }
  assert.doesNotMatch(JSON.stringify([release, sync.on, skills]), /CLOUDFLARE_R2_RELEASES_(AK|SK)/);
  assert.equal(sync.jobs.sync.steps[0].with.ref, '${{ github.sha }}');
  assert.match(workflow('dispatch-release-sync').jobs['dispatch-on-main'].steps[0].run, /release-sync.yml .*--ref main/);
  assert.doesNotMatch(JSON.stringify(workflow('dispatch-release-sync').jobs['dispatch-on-main']), /secrets\.|checkout/);
  assert.equal(sync.on.release, undefined);
});

test('environment preflight requires review and exactly one main branch rule before deployment', () => {
  const check = workflow('verify-release-environment').jobs.verify.steps[0];
  assert.equal(check.if, "inputs.environment != ''");
  const mainRule = { type: 'branch', name: 'main' };
  const run = ({
    ref = 'refs/heads/main', reviewers = ['owner'], restricted = true, missing = '',
    rules = [mainRule], total = 0,
  } = {}) => {
    const config = JSON.stringify({
      deployment_branch_policy: { custom_branch_policies: restricted },
      protection_rules: [{ type: 'required_reviewers', reviewers }],
    });
    const script = `
      gh() {
        case "$1 $2" in
          "api repos/nexu-io/opendesign-tv/environments/macos-signing")
            [[ "$MISSING" != environment ]] || return 1
            echo "$CONFIG" ;;
          "api repos/nexu-io/opendesign-tv/environments/macos-signing/deployment-branch-policies")
            [[ "$MISSING" != policies ]] || return 1
            echo "$POLICIES" ;;
          *) return 1 ;;
        esac
      }
    ` + check.run;
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, GITHUB_REPOSITORY: 'nexu-io/opendesign-tv', GITHUB_REF: ref,
        ENVIRONMENT: 'macos-signing', CONFIG: config, MISSING: missing,
        POLICIES: JSON.stringify({ total_count: total || rules.length, branch_policies: rules }),
      },
    });
  };
  assert.equal(run().status, 0);
  for (const ref of ['refs/heads/Main', 'refs/heads/dev', 'refs/tags/main']) assert.equal(run({ ref }).status, 1);
  assert.equal(run({ reviewers: [] }).status, 1);
  assert.equal(run({ restricted: false }).status, 1);
  const missing = run({ missing: 'environment' });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::.*macos-signing.*Settings.*Environments/);
  assert.equal(run({ missing: 'policies' }).status, 1);
  assert.equal(run({ total: 2 }).status, 1, 'additional rules on another page');
  const tag = { type: 'tag', name: 'main' };
  for (const rules of [[], [tag], [mainRule, tag], ...['*', 'dev', 'Main'].map(name => [{ type: 'branch', name }])]) {
    const invalid = run({ rules });
    assert.equal(invalid.status, 1, JSON.stringify(rules));
    assert.match(invalid.stdout, /::error::.*macos-signing.*main.*tag/);
  }
});

test('the migration keeps the organization team ID available to Mac and test-channel sync', () => {
  const guide = readFileSync('docs/releasing-desktop.md', 'utf8');
  assert.match(guide, /合并前.*三个.*环境/);
  assert.match(guide, /保留组织级.*APPLE_TEAM_ID.*测试渠道/);
  assert.doesNotMatch(guide, /\| `macos-signing` \|.*APPLE_TEAM_ID/);
  assert.match(guide, /\| `desktop-production-release` \|.*APPLE_TEAM_ID/);
  const upload = sync.jobs.sync.steps.find((s: { id?: string }) => s.id === 'upload');
  assert.equal(upload.env.APPLE_TEAM_ID, '${{ secrets.APPLE_TEAM_ID }}');
  assert.equal(release.jobs.sync.secrets, undefined);
  assert.equal(sync.on.workflow_call.secrets, undefined);
});

test('warmup exercises the Mac archive and assisted Windows installer with its actual icon', async () => {
  const { warmupOptions } = await import('../desktop/scripts/warm-electron-cache.mjs');
  const config = parse(readFileSync('desktop/electron-builder.yml', 'utf8'));
  const mac = warmupOptions('darwin');
  assert.deepEqual(mac.mac, config.mac.target.map((t: { target: string }) => t.target));
  assert.equal(mac.config.mac?.identity, null);
  assert.equal(mac.config.mac?.notarize, false);
  const win = warmupOptions('win32');
  assert.deepEqual(win.win, ['nsis']);
  assert.equal(win.config.nsis?.oneClick, config.nsis.oneClick);
  assert.equal(win.config.nsis?.allowToChangeInstallationDirectory, config.nsis.allowToChangeInstallationDirectory);
  assert.equal(win.config.win?.icon, resolve('desktop', config.win.icon));
  assert.deepEqual(warmupOptions('linux').linux, ['AppImage']);
  assert.throws(() => warmupOptions('unknown'), /Unsupported/);
});

test('only hosted Macs may sign, including test jobs, and candidate jobs have no cache writer', () => {
  const gate = candidate.jobs['verify-environment'];
  for (const profile of ['test', 'release']) {
    const inputs = { profile, sign: true, test_platform: 'mac-arm64' };
    assert.equal(runInNewContext(gate.with.environment.slice(3, -2), { inputs }), 'macos-signing');
    if (profile === 'test') {
      inputs.test_platform = 'windows';
      assert.equal(runInNewContext(gate.with.environment.slice(3, -2), { inputs }), '');
    }
  }
  assert.match(pkg.environment, /macos-signing/);
  assert.doesNotMatch(JSON.stringify([candidate, maintenance]), /opentv-macos-arm64/);
  assert.doesNotMatch(JSON.stringify(candidate), /CI_CACHE_WRITE|ci-cache-write/);
  const guard = pkg.steps[0];
  for (const host of ['self-hosted', 'github-hosted']) {
    const { status } = spawnSync('bash', ['-e', '-c', guard.run], {
      env: { RUNNER_ENVIRONMENT: host, RUNNER_OS: 'macOS', GITHUB_REF: 'refs/heads/main' },
    });
    assert.equal(status === 0, host === 'github-hosted');
  }
  const tests = workflow('agent-models-test').jobs.test;
  assert.doesNotMatch(JSON.stringify(tests), /secrets\./);
  assert.equal(tests.environment, undefined);
  assert.match(tests['runs-on'], /github.ref == 'refs\/heads\/main'/);
});

test('R2 restores precede npm ci and maintenance warms matching targets independently of signing', () => {
  const install = pkg.steps.findIndex((s: { run?: string }) => s.run?.includes('npm --prefix desktop ci'));
  const checks = workflow('ci').jobs.checks.steps.find((s: { name?: string }) => s.name === 'Desktop checks');
  for (const step of [pkg.steps[install], checks]) assert.equal(step.env.ELECTRON_SKIP_BINARY_DOWNLOAD, '1');
  const warm = maintenance.jobs['warm-electron-cache'];
  assert.equal(warm.environment, 'ci-cache-write');
  for (const kind of ['media', 'electron']) {
    const group = maintenance.jobs[`warm-${kind}-cache`].concurrency;
    assert.equal(group.group, 'warm-' + kind + '-${{ matrix.runner }}-${{ matrix.arch }}');
    assert.equal(group['cancel-in-progress'], false);
  }
  assert.ok(maintenance.on.push.paths.includes('desktop/package-lock.json'));
  assert.ok(maintenance.on.push.paths.includes('package-lock.json'));
  assert.deepEqual(warm.strategy.matrix.include.map((m: { runner: string }) => m.runner).sort(),
    ['macos-15', 'macos-15-intel', 'ubuntu-24.04', 'windows-2025']);
  for (const namespace of ['electron', 'npm']) {
    const before = JSON.stringify(pkg.steps.slice(0, install));
    assert.match(before, new RegExp('restore ' + namespace));
    assert.match(JSON.stringify(warm.steps), new RegExp('save ' + namespace));
  }
  assert.match(JSON.stringify(warm.steps), /warm-electron-cache.mjs/);
  for (const job of [pkg, maintenance.jobs['warm-media-cache']]) {
    assert.match(JSON.stringify(job.steps), /verify-media-cache/);
    assert.doesNotMatch(JSON.stringify(job.steps), /MEDIA_KEY.{0,20}matrix.runner/);
  }
});

test('signing scratch directory and temporary keychains are cleaned after success and failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mac-sign-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const code of [0, 7]) {
    const script = `
      security() { echo "$1"; }
      source scripts/ci/macos-signing-temp.sh
      test "$APP_BUILDER_TMP_DIR" = "$TMPDIR"
      touch "$TMPDIR/cert.p12" "$TMPDIR/signing.keychain-db"
      mkdir "$TMPDIR/nested path"
      touch "$TMPDIR/nested path/other.keychain"
      exit ${code}
    `;
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: dir, RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'macOS', GITHUB_REF: 'refs/heads/main' },
    });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stdout.trim(), 'delete-keychain\ndelete-keychain');
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('desktop caches use native targets, separate both architectures and isolate npm contents', () => {
  const env = { LOCALAPPDATA: 'local', RUNNER_TEMP: 'temp' };
  const win = desktopCache('electron', 'win32', 'x64', 'home', env);
  assert.match(win.key, /^win32-x64-[\da-f]{64}$/);
  assert.equal(win.baseDir, 'local');
  assert.deepEqual(win.paths, ['electron/Cache', 'electron-builder/Cache']);
  const apple = desktopCache('electron', 'darwin', 'arm64', 'home', env);
  assert.equal(apple.baseDir, join('home', 'Library', 'Caches'));
  assert.match(apple.key, /^darwin-arm64-/);
  assert.notEqual(apple.key, desktopCache('electron', 'darwin', 'x64', 'home', env).key);
  const npm = desktopCache('npm', 'win32', 'x64', 'home', env);
  assert.notEqual(npm.key, win.key);
  assert.equal(npm.baseDir, join('temp', 'opentv-npm'));
  assert.deepEqual(npm.paths, ['_cacache']);
  assert.match(desktopCache('media', 'linux', 'x64').key, /^linux-x64-/);
});

test('Mac saves Electron even when the packager needed no additional builder tools', t => {
  const home = mkdtempSync(join(tmpdir(), 'mac-cache-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const layout = desktopCache('electron', 'darwin', 'arm64', home);
  const paths = () => cachePathsToSave('electron', 'darwin', layout);
  assert.throws(paths, /Missing cache path: electron/);
  mkdirSync(join(layout.baseDir, 'electron'), { recursive: true });
  assert.deepEqual(paths(), ['electron']);
  mkdirSync(join(layout.baseDir, 'electron-builder'));
  assert.deepEqual(paths(), ['electron', 'electron-builder']);
});

test('media cache verifies both archive contents and the source records against the recipe', t => {
  const dir = mkdtempSync(join(tmpdir(), 'media-cache-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.media/sources'), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  const recipe = readFileSync('desktop/scripts/media.sh', 'utf8');
  for (const path of ['scripts/media.sh', '.media/sources/media.sh']) writeFileSync(join(dir, path), recipe);
  for (const path of ['scripts/MEDIA.txt', '.media/MEDIA.txt']) writeFileSync(join(dir, path), 'license');
  writeFileSync(join(dir, '.media/platform'), process.platform + '-' + process.arch);
  const records = [...recipe.matchAll(/^fetch (\S+) (\S+)/gm)].map(([, name, sha]) => `${sha}  ${name}  https://example.org`);
  const sources = join(dir, '.media/SOURCES.txt');
  writeFileSync(sources, records.join('\n'));
  const check = (hit: boolean) => spawnSync(process.execPath, [resolve('scripts/ci/verify-media-cache.ts')], {
    cwd: dir, encoding: 'utf8', env: { CACHE_HIT: String(hit) },
  });
  assert.equal(check(false).status, 0);
  assert.equal(check(true).status, 0);
  writeFileSync(sources, records.slice(1).join('\n'));
  assert.match(check(true).stderr, /checksum mismatch/);
  assert.match(check(false).stderr, /differ from pinned recipe/);
});
