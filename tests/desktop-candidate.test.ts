import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/desktop-candidate.yml', import.meta.url), 'utf8'));
const { validate, package: pkg } = workflow.jobs;
const plan = validate.steps.find((step: { id?: string }) => step.id === 'plan');

function matrix(overrides: Record<string, string> = {}) {
  const output = execFileSync('bash', ['-eo', 'pipefail', '-c', plan.run.replace('>> "$GITHUB_OUTPUT"', '')], {
    encoding: 'utf8', stdio: 'pipe',
    env: {
      ...process.env, PROFILE: 'release', SIGN: 'true', NOTARIZE: 'true',
      WINDOWS_SIGNER: 'ssign', MAC_ARM64_RUNNER: workflow.on.workflow_dispatch.inputs.mac_arm64_runner.default, INCLUDE_MAC_X64: 'false', INCLUDE_LINUX: 'false',
      ...overrides,
    },
  });
  return JSON.parse(output.trim().replace(/^matrix=/, '')).include;
}

test('release keeps both default platforms, optional architectures and signing checks', () => {
  const { inputs } = workflow.on.workflow_dispatch;
  assert.equal(inputs.profile.default, 'release');
  assert.equal(inputs.api_env.default, 'prod');
  assert.equal(inputs.enable_pricing, undefined);
  assert.equal(inputs.mac_arm64_runner.default, 'macos-15');
  assert.deepEqual(matrix(), [
    { runner: 'windows-2025', arch: 'x64', certum: true },
    { runner: 'macos-15', arch: 'arm64' },
  ]);
  const full = matrix({ INCLUDE_MAC_X64: 'true', INCLUDE_LINUX: 'true', MAC_ARM64_RUNNER: 'macos-26' });
  assert.deepEqual(full.map((job: { runner: string }) => job.runner),
    ['windows-2025', 'macos-26', 'macos-15-intel', 'ubuntu-24.04']);
  assert.throws(() => matrix({ MAC_ARM64_RUNNER: 'opentv-macos-arm64' }));
  assert.throws(() => matrix({ MAC_ARM64_RUNNER: 'blacksmith-6vcpu-macos-15' }));
  assert.throws(() => matrix({ MAC_ARM64_RUNNER: 'invalid' }));
  assert.throws(() => matrix({ SIGN: 'false' }));
  assert.throws(() => matrix({ WINDOWS_SIGNER: 'invalid' }));
  assert.equal(matrix({ SIGN: 'false', NOTARIZE: 'false' })[0].certum, false);
});

test('test builds exactly the selected platform without Certum, Intel or notarization', () => {
  const single = (platform: string, sign = 'true') => matrix({
    PROFILE: 'test', TEST_PLATFORM: platform, INCLUDE_LINUX: 'true', INCLUDE_MAC_X64: 'true',
    SIGN: sign, NOTARIZE: 'false',
  });
  assert.deepEqual(single('windows'), [{ runner: 'windows-2025', arch: 'x64', certum: false }]);
  assert.deepEqual(single('mac-arm64'), [{ runner: 'macos-15', arch: 'arm64' }]);
  assert.deepEqual(single('linux'), [{ runner: 'ubuntu-24.04', arch: 'x64' }]);
  assert.throws(() => single('mac-arm64', 'false'));
  assert.throws(() => single('mac-x64'));
  assert.match(workflow.env.NOTARIZE, /inputs.profile == 'release' && inputs.notarize/);
  assert.match(validate.steps[0].if, /inputs.profile == 'release'/);
  assert.match(pkg.environment, /matrix.certum && .*'windows-signing'/);
  const steps = pkg.steps;
  const index = (name: string) => steps.findIndex((step: { name?: string }) => step.name === name);
  assert.match(steps[index('Sign macOS app without notarization')].if, /inputs.sign && env.NOTARIZE != 'true'/);
  assert.match(steps[index('Sign and notarize macOS app and DMG')].if, /inputs.sign && env.NOTARIZE == 'true'/);
  const upload = index('Upload candidates and update metadata');
  assert.ok(index('Verify candidate files and update metadata') < upload);
});

test('only branch builds outside main supersede each other and pending signers queue', () => {
  const condition = "github.ref_type == 'branch' && github.ref != 'refs/heads/main'";
  assert.equal(workflow.concurrency.group, 'desktop-candidate-${{ ' + condition + ' && github.ref || github.run_id }}');
  assert.equal(workflow.concurrency['cancel-in-progress'], '${{ ' + condition + ' }}');
  assert.equal(pkg.concurrency.queue, 'max');
});

test('Linux test builds skip screenshot collection while Windows and Mac require screenshots', () => {
  const { screenshots } = workflow.jobs;
  // This job condition uses boolean operators shared by Actions and JavaScript.
  const condition = screenshots.if.slice(3, -2);
  const collect = (profile: string, platform: string, result = 'success', cancelled = false) =>
    runInNewContext(condition, {
      inputs: { profile, test_platform: platform },
      needs: { package: { result } },
      cancelled: () => cancelled,
    });
  assert.equal(collect('test', 'linux'), false);
  assert.equal(collect('test', 'windows'), true);
  assert.equal(collect('test', 'mac-arm64'), true);
  assert.equal(collect('release', 'linux'), true);
  assert.equal(collect('test', 'windows', 'failure'), true);
  assert.equal(collect('test', 'mac-arm64', 'skipped'), false);
  assert.equal(collect('release', 'windows', 'failure', true), false);

  const stage = pkg.steps.find((step: { with?: { name?: string } }) =>
    step.with?.name?.startsWith('ui-smoke-screenshots-stage-'));
  assert.equal(stage.with['if-no-files-found'], 'error');
  assert.equal(screenshots.steps.at(-1).with['if-no-files-found'], 'error');
});
