import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import { desktopCache } from '../scripts/ci/desktop-cache.ts';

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

test('environment preflight rejects non-main refs, missing environments, unreviewed and unrestricted environments', () => {
  const check = workflow('verify-release-environment').jobs.verify.steps[0];
  const run = (ref: string, reviewers: string[], restricted = true, missing = false) => {
    const config = JSON.stringify({
      deployment_branch_policy: { custom_branch_policies: restricted },
      protection_rules: [{ type: 'required_reviewers', reviewers }],
    });
    const script = 'gh() { ' + (missing ? 'return 1' : 'echo "$CONFIG"') + '; }\n' + check.run;
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'nexu-io/opendesign-tv', GITHUB_REF: ref, ENVIRONMENT: 'macos-signing', CONFIG: config },
    }).status;
  };
  const main = 'refs/heads/main';
  assert.equal(run(main, ['owner']), 0);
  for (const ref of ['refs/heads/Main', 'refs/heads/dev', 'refs/tags/main']) assert.notEqual(run(ref, ['owner']), 0);
  assert.notEqual(run(main, []), 0);
  assert.notEqual(run(main, ['owner'], false), 0);
  assert.notEqual(run(main, ['owner'], true, true), 0);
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
      exit ${code}
    `;
    const result = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: dir, RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'macOS', GITHUB_REF: 'refs/heads/main' },
    });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stdout.trim(), 'delete-keychain');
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
