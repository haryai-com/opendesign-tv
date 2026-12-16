import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { publishSkillCatalogToR2 } from '../scripts/publish-skills-r2.ts';
import { DEFAULT_SKILLS_DIR } from '../scripts/skills-catalog.ts';
import { DEFAULT_HOSTED_SKILLS_CATALOG_URL } from '../shared/skill-catalog.ts';

const commit = 'a'.repeat(40);
const preview = { commit, endpoint: '', bucket: '', dryRun: true };
const offline = {
  execute: async () => assert.fail('dry run called a subprocess'),
  currentMainCommit: async () => assert.fail('dry run queried remote main'),
  fetcher: async () => assert.fail('dry run made an HTTP request'),
};

const workflow = parse(readFileSync(new URL('../.github/workflows/publish-skill-catalog.yml', import.meta.url), 'utf8'));
const steps: { if?: string; run?: string; env?: Record<string, string> }[] = workflow.jobs.publish.steps;
const approval = steps.find(step => step.env?.APPROVED_SHA)!;
const credentials = steps.find(step => step.env?.HAS_SKILLS_AK)!;
const options = { commit, endpoint: 'https://mock.r2.cloudflarestorage.com', bucket: 'mock-releases' };

test('skill publication is manual, main-only and keeps credentials out of the default preview', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const { inputs } = workflow.on.workflow_dispatch;
  assert.deepEqual(Object.keys(inputs), ['dry_run', 'approved_sha']);
  assert.equal(inputs.approved_sha.type, 'string');
  assert.equal(inputs.approved_sha.required, false);
  assert.equal(inputs.dry_run.type, 'boolean');
  assert.equal(inputs.dry_run.default, true);
  assert.deepEqual(workflow.permissions, { actions: 'read', contents: 'read' });
  const job = workflow.jobs.publish;
  assert.equal(job.if, "github.repository == 'nexu-io/opendesign-tv' && github.ref == 'refs/heads/main'");
  assert.equal(job.env.OPENTV_SKILLS_PREFIX, 'open-tv/skills');
  assert.equal(job.env.OPENTV_SKILLS_PUBLIC_ORIGIN, 'https://releases.open-design.ai');
  const commands = steps.filter(step => step.run?.includes('skills:publish:r2'));
  assert.equal(commands.length, 2);
  const [dry, live] = commands;
  assert.ok(steps.slice(0, steps.indexOf(dry)).some(step => step.run === 'npm run skills:check'));
  assert.equal(dry.if, "github.event.inputs.dry_run != 'false'");
  assert.match(dry.run!, /--channel main --dry-run/);
  assert.equal(live.if, "github.event.inputs.dry_run == 'false'");
  assert.match(live.run!, /test "\$OPENTV_R2_BUCKET" = open-design-releases/);
  assert.match(live.run!, /test "\$RELEASES_ORIGIN" = "\$OPENTV_SKILLS_PUBLIC_ORIGIN"/);
  assert.match(live.run!, /--channel main/);
  assert.doesNotMatch(live.run!, /--dry-run/);
  assert.equal(approval.env?.APPROVED_SHA, '${{ inputs.approved_sha }}');
  assert.equal(approval.if, live.if);
  assert.equal(credentials.if, live.if);
  assert.ok(steps.indexOf(approval) < steps.indexOf(credentials) && steps.indexOf(credentials) < steps.indexOf(live));
  assert.equal(credentials.env?.HAS_SKILLS_AK, "${{ secrets.CLOUDFLARE_R2_SKILLS_AK != '' }}");
  assert.equal(credentials.env?.HAS_SKILLS_SK, "${{ secrets.CLOUDFLARE_R2_SKILLS_SK != '' }}");
  assert.equal(live.env?.AWS_ACCESS_KEY_ID, '${{ secrets.CLOUDFLARE_R2_SKILLS_AK }}');
  assert.equal(live.env?.AWS_SECRET_ACCESS_KEY, '${{ secrets.CLOUDFLARE_R2_SKILLS_SK }}');
  assert.doesNotMatch(JSON.stringify(workflow, (_, value) => value === live || value === credentials ? undefined : value), /secrets\./);
  const summary = steps.find(step => step.run?.includes('jq -er'))!;
  assert.match(summary.run!, /approved_sha.*\.commit/);
  assert.match(summary.run!, /\.objectListSha256/);
});

test('live publication fails closed for missing or incomplete skill credentials', () => {
  for (const ak of ['true', 'false']) {
    for (const sk of ['true', 'false']) {
      const { status } = spawnSync('bash', ['-e', '-c', credentials.run!], {
        env: { HAS_SKILLS_AK: ak, HAS_SKILLS_SK: sk },
      });
      assert.equal(status === 0, ak === 'true' && sk === 'true');
    }
  }
});

test('missing, malformed, mismatched or stale approval fails before any R2 write', async () => {
  let writes = 0;
  let remoteChecks = 0;
  const run = async (approvedSha: string, remoteHead: string) => {
    const gate = spawnSync('bash', ['-eo', 'pipefail', '-c', approval.run!], {
      env: { APPROVED_SHA: approvedSha, GITHUB_SHA: commit },
      encoding: 'utf8',
    });
    if (gate.error) throw gate.error;
    if (gate.status !== 0) throw new Error(gate.stdout);
    return publishSkillCatalogToR2(options, {
      currentMainCommit: async () => { remoteChecks++; return remoteHead; },
      execute: async () => { writes++; return assert.fail('unexpected R2 write'); },
      fetcher: offline.fetcher,
    });
  };
  for (const invalid of ['', 'a'.repeat(7), '*', commit.toUpperCase(), 'b'.repeat(40)]) {
    await assert.rejects(run(invalid, commit), /approved_sha must match/);
  }
  assert.equal(remoteChecks, 0);
  await assert.rejects(run(commit, 'b'.repeat(40)), /stale commit/);
  assert.equal(remoteChecks, 1);
  assert.equal(writes, 0);
});

test('offline preview lists exactly the keys and SHA-256 digests verified during promotion', async () => {
  const plan = await publishSkillCatalogToR2(preview, offline);
  assert.equal(plan.pointerUrl, DEFAULT_HOSTED_SKILLS_CATALOG_URL);
  const uploaded: Record<string, string> = {};
  const bytes = new Map<string, Buffer>();
  const contentTypes = new Map<string, string>();
  const deps = {
    currentMainCommit: async () => commit,
    execute: async (command: string, args: string[]) => {
      assert.equal(command, 'aws');
      const key = args[args.indexOf('--key') + 1];
      assert.match(key, /^open-tv\/skills\//);
      const body = await readFile(args[args.indexOf('--body') + 1]);
      uploaded[key] = createHash('sha256').update(body).digest('hex');
      bytes.set(key, body);
      contentTypes.set(key, args[args.indexOf('--content-type') + 1]);
      return '';
    },
    fetcher: async (url: string | URL | Request) => {
      const key = new URL(String(url)).pathname.slice(1);
      return new Response(new Uint8Array(bytes.get(key)!), {
        headers: { 'Content-Type': contentTypes.get(key)!.split(';')[0].toUpperCase() },
      });
    },
  };
  const result = await publishSkillCatalogToR2(options, deps);
  assert.deepEqual(result.objectSha256, plan.objectSha256);
  assert.deepEqual(plan.objectSha256, uploaded);
  assert.equal(plan.objectListSha256, createHash('sha256').update(JSON.stringify(uploaded)).digest('hex'));
  assert.equal(result.objectListSha256, plan.objectListSha256);
  const snapshot = `open-tv/skills/snapshots/${commit}/catalog.json`;
  const pointer = 'open-tv/skills/main/catalog.json';
  assert.deepEqual(Object.keys(uploaded).slice(-2), [snapshot, pointer]);
  assert.equal(uploaded[snapshot], uploaded[pointer]);
  for (const key of plan.uploadedObjects) assert.equal(key, `open-tv/skills/objects/${uploaded[key]}`);

  for (const [status, error] of [[206, /HTTP 206/], [200, /SHA-256 mismatch/]] as const) {
    await assert.rejects(publishSkillCatalogToR2(options, {
      ...deps,
      fetcher: async url => String(url) === plan.pointerUrl
        ? new Response(status === 200 ? 'stale' : new Uint8Array(bytes.get(pointer)!), {
          status, headers: { 'Content-Type': 'application/json' },
        })
        : deps.fetcher(url),
    }), error);
  }

  for (const target of [plan.uploadedObjects[0], snapshot, pointer]) {
    await assert.rejects(publishSkillCatalogToR2(options, {
      ...deps,
      fetcher: async url => {
        const res = await deps.fetcher(url);
        if (String(url).endsWith(target)) res.headers.set('Content-Type', 'text/html');
        return res;
      },
    }), /Content-Type mismatch/);
  }
});

test('offline preview rejects unregistered MCP tools and incorrect file MIME types', async t => {
  const skillsDir = await mkdtemp(path.join(tmpdir(), 'skill-preview-'));
  t.after(() => rm(skillsDir, { recursive: true, force: true }));
  await cp(DEFAULT_SKILLS_DIR, skillsDir, { recursive: true });
  const file = path.join(skillsDir, 'catalog.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  const fileEntry = manifest.skills[0].files[0];
  const original = fileEntry.mediaType;
  fileEntry.mediaType = 'text/html';
  await writeFile(file, JSON.stringify(manifest));
  await assert.rejects(publishSkillCatalogToR2({ ...preview, skillsDir }, offline), /mediaType mismatch/);
  fileEntry.mediaType = original;
  manifest.skills[0].mcpTools.push('opentv_missing_tool');
  await writeFile(file, JSON.stringify(manifest));
  await assert.rejects(publishSkillCatalogToR2({ ...preview, skillsDir }, offline), /unknown MCP tool "opentv_missing_tool"/);
});
