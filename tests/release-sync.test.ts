import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';
import { channelFeed, compareVersions, isLatestRelease, stagingPercentage } from '../scripts/release/channel.ts';
import { buildCard, send } from '../scripts/release/feishu-release-card.ts';
import { completeRelease, installerNotes, pruneRelease, type Release } from '../scripts/release/github.ts';
import { inspectRelease, plan, prunePlan, sums, verify } from '../scripts/release/manifest.ts';
import { updatePointers } from '../scripts/release/pointers.ts';
import { installScriptKey, latestKey, publish, type Store } from '../scripts/release/r2.ts';

const installers = [
  'OpenDesign-TV-0.1.0-mac-arm64.dmg', 'OpenDesign-TV-0.1.0-mac-x64.dmg',
  'OpenDesign-TV-0.1.0-win-x64-setup.exe', 'OpenDesign-TV-0.1.0-linux-x86_64.AppImage',
];
const stableDownloads = [
  'latest/OpenDesign-TV-mac-arm64.dmg', 'latest/OpenTV-mac-arm64.dmg',
  'latest/OpenDesign-TV-mac-x64.dmg', 'latest/OpenTV-mac-x64.dmg',
  'latest/OpenDesign-TV-win-x64-setup.exe', 'latest/OpenTV-win-x64-setup.exe',
];

function fixture(names = installers, checksumCount = names.length, contents: Record<string, string> = {}) {
  const asset = (name: string, bytes: string) => ({
    name, size: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  });
  const assets = names.map(name => asset(name, contents[name] ?? name));
  const checksums = assets.slice(0, checksumCount).map(f => f.digest.slice(7) + '  ' + f.name).join('\n');
  const release = {
    tag_name: 'v0.1.0-test.1', draft: false, prerelease: true, published_at: '2026-12-16T01:48:02Z',
    assets: [...assets, asset(sums, checksums)],
  };
  return { release, checksums };
}

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop candidates default to signed and notarized Mac builds with Intel and Linux opt-in', () => {
  const workflow = new URL('../.github/workflows/desktop-candidate.yml', import.meta.url);
  const { inputs } = parse(readFileSync(workflow, 'utf8')).on.workflow_dispatch;
  assert.equal(inputs.sign.default, true);
  assert.equal(inputs.notarize.default, true);
  assert.equal(inputs.mac_arm64_runner.default, 'macos-15');
  assert.deepEqual(inputs.mac_arm64_runner.options, ['macos-15', 'macos-26']);
  assert.equal(inputs.include_mac_x64.default, false);
  assert.equal(inputs.include_linux.default, false);
});

test('uses the tag for paths and the original filenames for every verified asset', async t => {
  const dir = temp(t);
  const names = [...installers, 'latest-mac.yml', 'OpenDesign-TV-0.1.0-mac-arm64.zip.blockmap'];
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  assert.equal(latestKey(manifest), 'opentv/desktop/test/latest.json');
  assert.equal(manifest.files[0].url, 'https://releases.open-design.ai/opentv/desktop/test/0.1.0-test.1/' + names[0]);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);
  const incomplete = fixture(names, 3);
  writeFileSync(join(dir, sums), incomplete.checksums);
  await assert.rejects(verify(plan(incomplete.release), dir), /Missing checksum/);
  writeFileSync(join(dir, names[0]), names[0].toUpperCase());
  await assert.rejects(verify(manifest, dir), /GitHub asset mismatch/);
});

test('verifies a release without Linux and only shows available downloads', async t => {
  const dir = temp(t);
  const names = installers.filter(name => !name.endsWith('.AppImage'));
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);

  for (const synced of [true, false]) {
    const { card } = buildCard(manifest, synced);
    const buttons = card.body.elements.filter(e => 'behaviors' in e);
    assert.deepEqual(buttons.map(b => b.behaviors[0].default_url.split('/').at(-1)), names);
    const text = JSON.stringify(card);
    for (const name of names) assert.ok(text.includes(`/f/opentv/prerelease/${manifest.version}/${name}`));
    assert.doesNotMatch(text, /install\.sh|curl/);
    assert.doesNotMatch(text, /linux|AppImage|chmod/i);
  }
});

test('allows test channel to omit mac-x64 while keeping it required for stable', async t => {
  const dir = temp(t);
  const armAndWin = installers.filter(name => !name.includes('mac-x64') && !name.endsWith('.AppImage'));
  const { release, checksums } = fixture(armAndWin);
  const testManifest = plan(release);
  for (const name of armAndWin) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(testManifest, dir);
  for (const synced of [true, false]) {
    const { card } = buildCard(testManifest, synced);
    const text = JSON.stringify(card);
    for (const name of armAndWin) assert.ok(text.includes(`/f/opentv/prerelease/${testManifest.version}/${name}`));
    assert.doesNotMatch(text, /Intel|mac-x64/i);
  }
  assert.throws(() => plan({ ...release, tag_name: 'v0.1.0', prerelease: false }), /mac-x64/);
});

test('includes signed Mac ZIPs in checksum verification without adding download buttons', async t => {
  const dir = temp(t);
  const zips = ['OpenDesign-TV-0.1.0-mac-arm64.zip', 'OpenDesign-TV-0.1.0-mac-x64.zip'];
  const names = [...installers, ...zips];
  const { release, checksums } = fixture(names);
  const manifest = plan(release);
  for (const name of names) writeFileSync(join(dir, name), name);
  writeFileSync(join(dir, sums), checksums);
  await verify(manifest, dir);
  assert.deepEqual(manifest.files.filter(f => f.name.endsWith('.zip')).map(f => f.name), zips);
  assert.equal(buildCard(manifest, false).card.body.elements.filter(e => e.tag === 'button').length, 4);
  assert.equal(buildCard(manifest, true).card.body.elements.filter(e => e.tag === 'button').length, 4);
  const missingZip = fixture(names, names.length - 1);
  writeFileSync(join(dir, sums), missingZip.checksums);
  await assert.rejects(verify(plan(missingZip.release), dir), /Missing checksum: OpenDesign-TV-0.1.0-mac-x64.zip/);
});

test('rejects incomplete, ambiguous and unsafe releases', () => {
  const { release } = fixture();
  assert.throws(() => plan({ ...release, draft: true }));
  assert.throws(() => plan({ ...release, tag_name: 'v1.0.0/../../' }));
  for (const id of ['mac-arm64', 'win-x64']) {
    const missing = installers.filter(name => !name.includes(id));
    assert.throws(() => plan(fixture(missing).release), new RegExp(id));
  }
  const missingMacIntel = installers.filter(name => !name.includes('mac-x64'));
  assert.throws(() => plan({ ...fixture(missingMacIntel).release, tag_name: 'v0.1.0', prerelease: false }), /mac-x64/);
  assert.throws(() => plan(fixture([...installers, 'OpenDesign-TV-other-mac-x64.dmg']).release), /mac-x64/);
  assert.throws(() => plan(fixture([...installers, 'OpenDesign-TV-other-linux-x86_64.AppImage']).release), /linux-x64/);
  assert.throws(() => plan(fixture([...installers, '../latest.yml']).release), /Invalid/);
  assert.throws(() => plan(fixture([...installers, installers[0]]).release), /Duplicate/);
  release.assets[0].digest = '';
  assert.throws(() => plan(release), /digest/);
});

// Published release after GitHub cleanup. The checked-in draft has different upgrade instructions.
const snapshot = readFileSync(new URL('./fixtures/release-v0.1.1.json', import.meta.url), 'utf8');
const published: Parameters<typeof inspectRelease>[0] & { body: string } = JSON.parse(snapshot);
const releaseBody = published.body;
const stableManifest = inspectRelease(published);
const releaseUrl = 'https://github.com/nexu-io/opendesign-tv/releases/tag/v0.1.1';

function highlights(body: string | null) {
  const [first] = buildCard(stableManifest, true, body).card.body.elements;
  assert.ok('content' in first);
  return first.content;
}

test('unsigned card preview reads the published v0.1.1 body and uses its first six Chinese leads', t => {
  const root = temp(t);
  const dir = join(root, 'opentv-release');
  mkdirSync(dir);
  writeFileSync(join(dir, 'latest.json'), JSON.stringify(stableManifest));
  writeFileSync(join(dir, 'github.json'), snapshot);
  const result = spawnSync(process.execPath, ['scripts/release/sync.ts', 'card'], {
    encoding: 'utf8', env: { RUNNER_TEMP: root, SYNCED: 'true' },
  });
  assert.equal(result.status, 0, result.stderr);
  const preview = readFileSync(join(dir, 'card.json'), 'utf8');
  assert.deepEqual(JSON.parse(preview), buildCard(stableManifest, true, releaseBody));
  assert.equal(highlights(releaseBody), [
    '**本次更新**', '- 下载提速。', '- 随时检查更新。', '- 名称与语言。', '- 画布生成。', '- 短剧改编。', '- 导演分镜。',
    `[查看完整说明](${releaseUrl})`,
  ].join('\n'));
  assert.doesNotMatch(preview, /UTC|curl|安装提示|SHA-256|Linux|项目分享|Faster downloads/);
  for (const file of stableManifest.files) {
    assert.ok(preview.includes(file.url));
    assert.ok(preview.includes(`https://mirror.inner.nexu.space/f/opentv/stable/0.1.1/${file.name}`));
  }
  const english = releaseBody.split('## 中文说明')[0];
  assert.match(highlights(english), /^\*\*本次更新\*\*\n- Faster downloads\.\n- Check for updates anytime\./);
});

test('a curated list overrides v0.1.1 notes and drops engineering references before counting items', () => {
  const items = [
    '- **后台更新**，退出时自动安装。 (#123)',
    '- [#432](https://github.com/nexu-io/opendesign-tv/pull/432)',
    '- `abcdef0`',
    '- https://github.com/nexu-io/opendesign-tv/actions/runs/12345/job/9876',
    '- 画布支持批量生成。',
    '- 构建记录 [构建](https://github.com/nexu-io/opendesign-tv/actions/runs/432)',
    '- 修复导出画幅。 （OPENTV-321） ' + 'aB12'.repeat(10),
    '- run 12345',
  ].join('\r\n');
  const expected = '**本次更新**\n- **后台更新**，退出时自动安装。\n- 画布支持批量生成。\n- 修复导出画幅。';
  for (const list of [items, `<!--\n${items}\n-->`]) {
    assert.equal(highlights(`${releaseBody}\n<!-- feishu-summary -->\n${list}\n<!-- /feishu-summary -->`), expected);
  }
});

test('only bold list leads from update and fix sections survive in the fallback', () => {
  const body = [
    "## What's new", '- **Faster downloads. (#123)** Details', '- **765432a**', '- no **lead**',
    '### Fixes', '- **Fixed UTF-8 subtitles.** Details https://github.com/org/repo/pull/42',
    '- **Better audio. ABCDEF7** https://github.com/org/repo/actions/runs/135',
    '## Installation', '- **Ignore this.**',
  ].join('\n');
  assert.equal(highlights(body), '**本次更新**\n- Faster downloads.\n- Fixed UTF-8 subtitles.\n- Better audio.');
});

function curated(...items: string[]) {
  return highlights(['<!-- feishu-summary -->', ...items.map(item => '- ' + item), '<!-- /feishu-summary -->'].join('\n'));
}

for (const item of [
  'OpenDesign-TV-0.1.1-mac-arm64.dmg',
  '请参阅 https://open-design.ai/abcdef1',
  '转场从 1 < 2 变为 3 > 2',
  '支持背景色 #000000、#111827、#63fe13、#ff0000、#aabbccdd、#123456',
  '修复轨道 #1 与镜头 #2 同步问题，支持 C#12',
  '支持最高 1000000 像素与 20261216 格式命名',
  '支持 1920x1080 与 1080p 导出，码率 8000000 bps',
  '支持版本 v0.1.1 和 0.1.1234567',
  'Fixed defaced and acceded facade decade feedback effaced',
  '支持 UTF-8、UTF-16、UTF-32 字幕导出',
  '提供 SHA-256 与 SHA-512 校验，支持 BT-709、BT-2020 色域',
  '修复 RTX-4090 与 AES-256 兼容性，修复 HTTP-502 重试',
  '保留 #12345678、#a123bcde、abcdef1234567 和 123abc',
]) {
  test('preserves user-facing text: ' + item, () => {
    assert.equal(curated(item), '**本次更新**\n- ' + item);
  });
}

for (const reference of [
  '[OPEND-1234](https://plane.powerformer.net/powerformer/browse/OPEND-1234/)',
  'https://plane.powerformer.net/powerformer/projects/1a2b3c4d-5e6f-7890-abcd-ef1234567890/issues/9a8b7c6d',
  'https://code.powerformer.net/org/project',
  'https://sentry.powerformer.net/issues/4',
  'https://other.powerformer.net/path',
  'linear.app/team/issue/TV-5',
  ...['pull/432', 'issues/380', 'compare/v0.1.0...v0.1.1', 'runs/123456789', 'actions/runs/123/job/4',
    'actions/workflows/desktop-release.yml', 'commit/abcdef0', 'commits/main']
    .map(path => 'https://github.com/nexu-io/opendesign-tv/' + path),
]) {
  test('omits the entire item before shortening an engineering link: ' + reference, () => {
    assert.equal(curated('修复崩溃 ' + reference, '下载提速。'), '**本次更新**\n- 下载提速。');
    assert.equal(highlights(`## Fixes\n- **修复崩溃 ${reference}**\n- **下载提速。**`), '**本次更新**\n- 下载提速。');
  });
}

for (const id of ['opend-1234', 'TV-5', 'BUG-9', 'OPENTV-321', '#123', 'PR #123456', 'a1b2c3d', '12345678abcd', 'aB12'.repeat(10)]) {
  test('filters standalone engineering references: ' + id, () => {
    assert.equal(curated('修复导出。 ' + id), '**本次更新**\n- 修复导出。');
  });
}

test('does not leave partial URLs or empty formatting after removing references', () => {
  const url = 'https://open-design.ai/docs/' + 'x'.repeat(70);
  assert.equal(curated('查看 ' + url), `**本次更新**\n- 查看…\n[查看完整说明](${releaseUrl})`);
  assert.equal(curated('打开 [指南](https://open-design.ai/docs_(Mac))'), '**本次更新**\n- 打开 指南');
  assert.equal(curated('修复 **OPEND-123** 导出'), '**本次更新**\n- 修复 导出');
});

test('strips Feishu markup and keeps public link labels without their destinations', () => {
  const item = '<at id=all></at><font color="red">更新</font> [帮助](https://open-design.ai/docs)';
  assert.equal(curated(item), '**本次更新**\n- 更新 帮助');
  assert.equal(curated('[发布页](https://github.com/org/repo/releases/tag/v1)'), '**本次更新**\n- 发布页');
});

for (const [name, markup] of [
  ['bold', '**' + '字'.repeat(80) + '**'],
  ['code', '`' + '字'.repeat(80) + '`'],
  ['link', '[' + '字'.repeat(80) + '](https://open-design.ai/docs)'],
]) {
  test('shortens ' + name + ' without splitting markup or swallowing the next line', () => {
    assert.equal(curated(markup, '下一条'), `**本次更新**\n- ${'字'.repeat(59)}…\n- 下一条\n[查看完整说明](${releaseUrl})`);
  });
}

test('counts complete emoji as single characters when shortening a line', () => {
  const family = '👨‍👩‍👧‍👦';
  assert.equal(curated(family.repeat(15)), '**本次更新**\n- ' + family.repeat(15));
  assert.equal(curated(family.repeat(61)), `**本次更新**\n- ${family.repeat(59)}…\n[查看完整说明](${releaseUrl})`);
});

test('falls back when the summary is empty, malformed or has no safe bullets', () => {
  for (const summary of ['<!--\n-->', '漏写列表符', '- #123']) {
    const body = `<!-- feishu-summary -->\n${summary}\n<!-- /feishu-summary -->\n## Fixes\n- **Fixed.**`;
    assert.equal(highlights(body), '**本次更新**\n- Fixed.');
  }
});

test('skips fenced examples, including fake summary markers, headings and bullets', () => {
  const body = [
    "## What's new ##", '- **First.**',
    '```sh', '# shell comment', '- **Hidden.**', '```', '- **Second.**',
    '~~~markdown', '<!-- feishu-summary -->', '- Fake', '<!-- /feishu-summary -->', '~~~',
    '### Fixes ###', '- **Third.**',
  ].join('\n');
  assert.equal(highlights(body), '**本次更新**\n- First.\n- Second.\n- Third.');
});

test('overlong or missing updates point to the full release without empty bullets', () => {
  const link = `[查看完整说明](${releaseUrl})`;
  assert.equal(highlights(null), '**本次更新**\n' + link);
  assert.equal(highlights('## Fixes\n- **#123**'), '**本次更新**\n' + link);
  const long = '<!-- feishu-summary -->\n- ' + '🎬'.repeat(100) + '画布\n<!-- /feishu-summary -->';
  assert.equal(highlights(long), '**本次更新**\n- ' + '🎬'.repeat(59) + '…\n' + link);
});

test('Card 2.0 uses GitHub until synced and maps mirror channels independently', () => {
  const { release } = fixture();
  for (const prerelease of [true, false]) {
    const tag = prerelease ? release.tag_name : 'v0.1.0';
    const manifest = plan({ ...release, tag_name: tag, prerelease }, 'https://cdn.example.org/');
    const channel = prerelease ? 'test' : 'stable';
    for (const synced of [true, false]) {
      const { card } = buildCard(manifest, synced, releaseBody);
      assert.equal(card.schema, '2.0');
      assert.equal(card.header.title.content, `OpenDesign TV ${tag}${prerelease ? ' 测试版' : ''} 已发布`);
      assert.equal(card.header.template, prerelease ? 'blue' : 'green');
      assert.equal(card.config.summary.content, card.header.title.content);
      const buttons = card.body.elements.filter(b => 'behaviors' in b);
      const text = JSON.stringify(card);
      assert.equal(text.includes('测试版不自动更新'), prerelease);
      assert.doesNotMatch(text, /UTC|curl|install\.sh|安装提示|xattr|chmod|历史版本/);
      const base = synced ? `https://cdn.example.org/opentv/desktop/${channel}/${tag.slice(1)}`
        : `https://github.com/nexu-io/opendesign-tv/releases/download/${tag}`;
      assert.deepEqual(buttons.map(b => b.text.content), ['macOS Apple 芯片', 'macOS Intel', 'Windows 安装版', 'Linux AppImage']);
      const footer = card.body.elements.at(-1);
      assert.ok(footer && 'text_size' in footer && footer.text_size === 'notation');
      assert.doesNotMatch(footer.content, /<\/?font/);
      assert.match(footer.content, /^内网镜像下载 .* · \[GitHub 发布页\]/);
      assert.ok(footer.content.endsWith(`(https://github.com/nexu-io/opendesign-tv/releases/tag/${tag})`));
      buttons.forEach((button, i) => {
        assert.equal(button.behaviors[0].default_url, base + '/' + installers[i]);
        assert.equal(button.type, i ? 'default' : 'primary_filled');
        assert.ok(footer.content.includes(`/f/opentv/${prerelease ? 'prerelease' : 'stable'}/${tag.slice(1)}/${installers[i]}`));
      });
    }
  }
});

test('Feishu delivery validates its destination and signs the preview payload offline', async t => {
  const card = buildCard(stableManifest, true, releaseBody);
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 0 }));
  const destination = new URL('/open-apis/bot/v2/hook/test-only', 'https://open.feishu.cn');
  await assert.rejects(send(card, destination.href + '?redirect=true'), /Invalid Feishu webhook/);
  await assert.rejects(send(card, destination.href.replace('open.feishu.cn', 'example.org')), /Invalid Feishu webhook/);
  assert.equal(request.mock.callCount(), 0);

  const key = 'test-only';
  await send(card, destination.href, key);
  const [, init] = request.mock.calls[0].arguments;
  assert.equal(init?.method, 'POST');
  assert.equal(init?.redirect, 'error');
  const { timestamp, sign, ...payload } = JSON.parse(String(init?.body));
  assert.match(timestamp, /^\d+$/);
  assert.equal(sign, createHmac('sha256', timestamp + '\n' + key).digest('base64'));
  assert.deepEqual(payload, card);

  request.mock.mockImplementationOnce(async () => Response.json({ StatusCode: 0 }));
  await send(card, destination.href);
  assert.deepEqual(JSON.parse(String(request.mock.calls[1].arguments[1]?.body)), card);
  for (const response of [Response.json({ code: 1 }), Response.json({ code: 0 }, { status: 503 }), new Response('invalid')]) {
    request.mock.mockImplementationOnce(async () => response);
    await assert.rejects(send(card, destination.href), /Feishu rejected card/);
  }
  request.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
  await assert.rejects(send(card, destination.href), { message: 'Feishu request failed' });
});

test('R2 protects other versions from conflicts and checks public sizes before committing latest', async t => {
  const dir = temp(t);
  const manifest = plan(fixture().release);
  const latest = latestKey(manifest);
  const installScript = installScriptKey(manifest);
  const writes: string[] = [];
  const store: Store = {
    get(key, path) {
      writeFileSync(path, key === latest ? JSON.stringify({ ...manifest, version: '0.1.0-test.2' }) : 'different');
      return 'etag';
    },
    put(key) { writes.push(key); },
    copy(_source, key) { writes.push(key); },
    async check() {},
  };
  await assert.rejects(publish(manifest, dir, store), /Refusing to overwrite/);
  await assert.rejects(publish(manifest, dir, store, false), /Refusing to overwrite/);
  assert.equal(writes.length, 0);
  store.get = () => undefined;
  store.check = async url => { if (url.endsWith(sums)) throw new Error('wrong size'); };
  await assert.rejects(publish(manifest, dir, store), /wrong size/);
  assert.equal(writes.length, manifest.files.length);
  assert.ok(!writes.includes(latest));
  assert.ok(!writes.includes(installScript));
  store.check = async () => {};
  store.get = (key, path) => {
    if (key === latest || key === installScript) return;
    const name = key.split('/').at(-1)!;
    writeFileSync(path, name === sums ? fixture().checksums : name);
    return 'etag';
  };
  writes.length = 0;
  await publish(manifest, dir, store);
  assert.deepEqual(writes, [latest, installScript, ...installers.map(name =>
    'opentv/desktop/test/latest/' + name.replace('-0.1.0', ''))]);
  writes.length = 0;
  store.get = (key, path) => {
    if (key !== latest) return;
    writeFileSync(path, JSON.stringify({ ...manifest, version: '0.1.0-test.10', publishedAt: '2026-01-01T00:00:00Z' }));
    return 'etag';
  };
  await publish(manifest, dir, store);
  assert.ok(!writes.includes(latest));
  assert.ok(!writes.includes(installScript));

  assert.equal(writes.length, manifest.files.length);
  writes.length = 0;
  await publish(manifest, dir, store, false);
  assert.equal(writes.length, manifest.files.length);
});

test('only the highest published version in this channel may update pointers', () => {
  const { release } = fixture();
  const stable = { ...release, tag_name: 'v0.1.0', prerelease: false };
  const next = { ...stable, tag_name: 'v0.2.0' };
  const nextTest = { ...stable, tag_name: 'v0.2.0-test.1' };
  assert.equal(isLatestRelease(plan(stable), [stable, nextTest, { ...next, draft: true }]), true);
  assert.equal(isLatestRelease(plan(stable), [next]), false);
  assert.equal(isLatestRelease(plan(release), [next]), true);
  assert.equal(isLatestRelease(plan(release), [nextTest]), false);
  assert.equal(compareVersions('0.1.0-test.10', 'v0.1.0-test.9'), 1);
  assert.equal(compareVersions('0.1.0-test.9', '0.1.0'), -1);
  assert.equal(compareVersions('0.10.0', '0.9.99'), 1);
});

test('R2 verifies all versioned assets before copying downloads and publishing both feeds last', async t => {
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const arm = 'OpenDesign-TV-0.1.0-mac-arm64.zip';
  const intel = 'OpenDesign-TV-0.1.0-mac-x64.zip';
  const win = installers[2];
  const macYaml = `version: 0.1.0
files:
- url: '${intel}'
  sha512: abc==
- url: ${arm}
  size: 123
path: "${intel}"
releaseNotes: |
  url: unchanged
releaseDate: '2026-12-16T09:15:10.697Z'
`;
  const winYaml = `version: 0.1.0
files:
  - url: ${win}
    sha512: def==
path: ${win}
sha512: def==
`;
  const names = [...installers, arm, intel, arm + '.blockmap', 'latest-mac.yml', 'latest.yml'];
  const { release } = fixture(names);
  const manifest = plan({ ...release, tag_name: 'v0.1.0', prerelease: false });
  const root = 'opentv/desktop/stable/';
  writeFileSync(join(files, 'latest-mac.yml'), macYaml);
  writeFileSync(join(files, 'latest.yml'), winYaml);
  const events: string[] = [];
  const feeds = new Map<string, string>();
  const store: Store = {
    get(key, path) {
      if (key === latestKey(manifest)) {
        writeFileSync(path, JSON.stringify(manifest));
        return 'current';
      }
      if (feeds.has(key)) return 'old-feed';
    },
    put(key, path, etag, headers) {
      events.push(key);
      if (key.startsWith(root + '0.1.0/')) return;
      assert.equal(headers?.cacheControl, 'no-cache');
      if (key === latestKey(manifest)) {
        assert.equal(etag, 'current');
      } else {
        assert.equal(etag, feeds.has(key) ? 'old-feed' : undefined);
        feeds.set(key, readFileSync(path, 'utf8'));
      }
    },
    copy(source, key, headers) {
      events.push(key);
      const name = key.split('/').at(-1)!.replace(/^(OpenDesign-TV|OpenTV)-/, 'OpenDesign-TV-0.1.0-');
      assert.equal(source, root + '0.1.0/' + name);
      assert.deepEqual(headers, {
        contentType: 'application/octet-stream', cacheControl: 'max-age=300',
        contentDisposition: `attachment; filename="${name}"`,
      });
    },
    async check(url) { events.push('HEAD ' + url); },
  };
  await publish(manifest, dir, store);
  assert.deepEqual(events, [
    ...manifest.files.flatMap(f => [root + '0.1.0/' + f.name, 'HEAD ' + f.url]),
    root + 'latest.json', ...stableDownloads.map(key => root + key), root + 'latest/OpenDesign-TV-linux-x86_64.AppImage',
    root + 'latest-mac.yml', root + 'latest.yml',
  ]);
  assert.equal(feeds.get(root + 'latest-mac.yml'), macYaml.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  assert.equal(feeds.get(root + 'latest.yml'), winYaml.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  assert.equal(readFileSync(join(files, 'latest-mac.yml'), 'utf8'), macYaml);
  assert.throws(() => channelFeed(winYaml.replace(win, '../other.exe'), manifest), /verified release asset/);
  assert.throws(() => channelFeed(winYaml.replace(win, 'https://example.org'), manifest), /verified release asset/);
  await publish(manifest, dir, store);
  events.length = 0;
  store.copy = () => { throw new Error('copy failed'); };
  await assert.rejects(publish(manifest, dir, store), /copy failed/);
  assert.equal(events.at(-1), latestKey(manifest));
});

test('manual backfills are silent by default and previews use the requested commit', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.equal(inputs.notify.default, false);
  assert.equal(inputs.prune_github.default, true);
  assert.match(workflow.jobs.sync.env.PRUNE_GITHUB, /vars.DESKTOP_RELEASE_PRUNE != 'false' && inputs.prune_github/);
  const cleanup = workflow.jobs.sync.steps.find((step: { run?: string }) => step.run?.endsWith('sync.ts prune'));
  assert.equal(cleanup.if, "env.DRY_RUN == 'false' && env.POINTERS_ONLY != 'true' && env.PRUNE_GITHUB == 'true' && steps.upload.outputs.synced == 'true'");
  assert.equal(cleanup.env.SYNCED, '${{ steps.upload.outputs.synced }}');
  assert.equal(inputs.feeds_only.default, false);
  assert.equal(inputs.staging_percentage.type, 'string');
  assert.equal(inputs.rollback_to.type, 'string');
  assert.match(workflow.jobs.sync.steps.at(-1).if, /env.POINTERS_ONLY != 'true' && env.STAGING_PERCENTAGE == ''/);
  assert.equal(inputs.dry_run.default, true);
  assert.equal(workflow.concurrency.queue, 'max');
  const steps = workflow.jobs.sync.steps;
  assert.match(steps[0].with.ref, /github.sha/);
  assert.match(steps.at(-1).if, /env.DRY_RUN == 'false' && inputs.notify/);
});

test('a rebuilt v0.1.0 replaces changed objects with their ETags and refreshes every stable pointer', async t => {
  const dir = temp(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const root = 'opentv/desktop/stable/';
  const zip = 'OpenDesign-TV-0.1.0-mac-arm64.zip';
  const intel = 'OpenDesign-TV-0.1.0-mac-x64.zip';
  const win = installers[2];
  const objects = new Map<string, string>();
  const writes: string[] = [];
  const checks: string[] = [];
  const store: Store = {
    get(key, path) {
      if (!objects.has(key)) return;
      writeFileSync(path, objects.get(key)!);
      return 'etag-' + key;
    },
    put(key, path, etag) {
      assert.equal(etag, objects.has(key) ? 'etag-' + key : undefined);
      objects.set(key, readFileSync(path, 'utf8'));
      writes.push(key);
    },
    copy(source, key) {
      objects.set(key, objects.get(source)!);
      writes.push(key);
    },
    async check(url, size) {
      const key = new URL(url).pathname.slice(1);
      assert.equal(objects.get(key)?.length, size);
      checks.push(key);
    },
  };
  async function sync(build: string, expectedReplacements = 0, percentage?: number, tag = 'v0.1.0', replace?: boolean) {
    const feed = (name: string) => `version: 0.1.0\nfiles:\n- url: ${name}\n  sha512: ${build}\npath: ${name}\n`;
    const binaries = [...installers.slice(0, 3), zip, intel, ...[zip, intel, win].map(name => name + '.blockmap')];
    const contents = {
      ...Object.fromEntries(binaries.map(name => [name, build + name])),
      'latest-mac.yml': feed(zip).replace('files:', `files:\n- url: ${intel}\n  sha512: ${build}`),
      'latest.yml': feed(win),
    };
    const names = Object.keys(contents);
    const { release, checksums } = fixture(names, names.length, contents);
    const manifest = plan({ ...release, tag_name: tag, prerelease: false });
    for (const [name, body] of Object.entries(contents)) writeFileSync(join(files, name), body);
    writeFileSync(join(files, sums), checksums);
    await verify(manifest, files);
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(manifest));
    writes.length = checks.length = 0;
    const status = await publish(manifest, dir, store, true, percentage, replace);
    assert.match(status, new RegExp(`Replaced ${expectedReplacements} versioned objects`));
    return manifest;
  }

  await sync('old');
  // Even identical files must not change the tag stored in the channel manifest.
  await assert.rejects(sync('old', 0, undefined, '0.1.0'), /Refusing to overwrite/);
  assert.deepEqual(writes, []);
  for (const tag of ['0.1.0', 'v0.1.0']) {
    await assert.rejects(sync('new', 11, undefined, tag), /Refusing to overwrite/);
    assert.deepEqual(writes, []);
  }
  const rebuilt = await sync('new', 11, undefined, 'v0.1.0', true); // Different SHA-256, identical byte counts.
  const versionKeys = rebuilt.files.map(f => root + '0.1.0/' + f.name);
  const pointers = ['latest.json', ...stableDownloads, 'latest-mac.yml', 'latest.yml'].map(key => root + key);
  assert.deepEqual(writes, [...versionKeys, ...pointers]);
  assert.deepEqual(checks, versionKeys);
  assert.equal(objects.get(root + 'latest.json'), JSON.stringify(rebuilt));
  for (const key of versionKeys) assert.equal(objects.get(key), readFileSync(join(files, key.split('/').at(-1)!), 'utf8'));
  for (const name of installers.slice(0, 3)) {
    const key = root + 'latest/' + name.replace('-0.1.0', '');
    assert.equal(objects.get(key), 'new' + name);
    assert.equal(objects.get(key.replace('OpenDesign-TV', 'OpenTV')), 'new' + name);
  }
  for (const name of ['latest-mac.yml', 'latest.yml']) {
    assert.equal(objects.get(root + name), objects.get(root + '0.1.0/' + name)!.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  }
  for (const name of ['latest.json', 'latest-mac.yml', 'latest.yml']) {
    assert.doesNotMatch(objects.get(root + name)!, /OpenTV-/);
  }

  await sync('new', 0, 10);
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    assert.equal(parse(objects.get(root + name)!).stagingPercentage, 10);
    assert.equal(parse(objects.get(root + '0.1.0/' + name)!).stagingPercentage, undefined);
  }
  assert.deepEqual(writes, pointers);
  assert.deepEqual(checks, versionKeys);
});

test('rollout percentage accepts whole percentages and distinguishes an omitted value from zero', () => {
  assert.equal(stagingPercentage(''), undefined);
  for (const valid of ['1', '25', '100']) assert.equal(stagingPercentage(valid), Number(valid));
  for (const invalid of ['0', '-1', '101', '1.2', ' 4', '10%', '1e1']) assert.throws(() => stagingPercentage(invalid));
});

function existingChannel(product = 'OpenDesign-TV') {
  const root = 'opentv/desktop/stable/';
  const prefix = root + '0.1.0/';
  const arm = product + '-0.1.0-mac-arm64.zip';
  const intel = product + '-0.1.0-mac-x64.zip';
  const downloads = installers.slice(0, 3).map(name => name.replace('OpenDesign-TV', product));
  const win = downloads[2];
  const binaries = [...downloads, arm, intel, ...[arm, intel, win].map(name => name + '.blockmap')];
  const hash = (name: string) => createHash('sha512').update(name).digest('base64');
  const feed = (...names: string[]) => `version: 0.1.0
files:
${names.map(name => `- url: ${name}\n  size: ${name.length}\n  sha512: ${hash(name)}`).join('\n')}
path: ${names[0]}
sha512: ${hash(names[0])}
releaseDate: '2026-12-16T09:15:10.697Z'
`;
  const contents = {
    ...Object.fromEntries(binaries.map(name => [name, name])),
    'latest-mac.yml': feed(arm, intel), 'latest.yml': feed(win),
  };
  const names = Object.keys(contents);
  const { release, checksums } = fixture(names, names.length, contents);
  const manifest = plan({ ...release, tag_name: 'v0.1.0', prerelease: false });
  const objects = new Map(Object.entries({ ...contents, [sums]: checksums }).map(([name, body]) => [prefix + name, body]));
  objects.set(root + 'latest.json', JSON.stringify(manifest));
  const events: string[] = [];
  const store: Store = {
    get(key, path) {
      events.push('get ' + key);
      if (!objects.has(key)) return;
      writeFileSync(path, objects.get(key)!);
      return key + '-etag';
    },
    put(key, path, etag, headers) {
      assert.equal(etag, objects.has(key) ? key + '-etag' : undefined);
      assert.equal(headers?.cacheControl, 'no-cache');
      events.push('put ' + key);
      objects.set(key, readFileSync(path, 'utf8'));
    },
    async check(url, size) {
      const key = new URL(url).pathname.slice(1);
      events.push('check ' + key);
      assert.equal(objects.get(key)?.length, size);
    },
    copy(source, key) {
      events.push('copy ' + key);
      assert.ok(source.startsWith(prefix));
      objects.set(key, objects.get(source)!);
    },
  };
  return { root, prefix, objects, events, manifest, store };
}

test('feeds_only stages and clears the current version without reading or uploading installers', async t => {
  const { root, prefix, objects, events, store } = existingChannel();
  for (const key of stableDownloads) objects.set(root + key, 'unchanged ' + key);
  const options = { tag: 'v0.1.0', channel: 'stable', feedsOnly: true };
  for (const percentage of [5, 100, undefined]) {
    events.length = 0;
    await updatePointers(temp(t), { ...options, percentage }, store);
    for (const key of stableDownloads) assert.equal(objects.get(root + key), 'unchanged ' + key);
    assert.deepEqual(events, [
      'get ' + root + 'latest.json', 'get ' + prefix + sums,
      'get ' + prefix + 'latest-mac.yml', 'get ' + prefix + 'latest.yml',
      'get ' + root + 'latest-mac.yml', 'put ' + root + 'latest-mac.yml',
      'get ' + root + 'latest.yml', 'put ' + root + 'latest.yml',
    ]);
    for (const name of ['latest-mac.yml', 'latest.yml']) {
      const feed = parse(objects.get(root + name)!);
      assert.equal(feed.stagingPercentage, percentage);
      assert.ok(feed.files.every((f: { url: string }) => f.url.startsWith('0.1.0/OpenDesign-TV-')));
      assert.equal(parse(objects.get(prefix + name)!).stagingPercentage, undefined);
    }
  }
  events.length = 0;
  await assert.rejects(updatePointers(temp(t), { ...options, tag: 'v0.0.9' }, store), /current R2 version/);
  objects.set(prefix + 'latest.yml', 'changed');
  await assert.rejects(updatePointers(temp(t), options, store), /does not match/);
  assert.ok(events.every(event => event.startsWith('get ')));
});

test('rollback verifies the entire R2 directory before restoring manifest, copies, then unstaged feeds', async t => {
  const { root, prefix, objects, events, manifest, store } = existingChannel();
  const latest = root + 'latest.json';
  objects.set(latest, JSON.stringify({ ...manifest, version: '0.2.0', tag: 'v0.2.0' }));
  const before = new Map(objects);
  const options = { rollbackTo: '0.1.0', channel: 'stable', feedsOnly: false };
  await updatePointers(temp(t), options, store);
  assert.equal(events.filter(e => e.startsWith('check ')).length, manifest.files.length);
  assert.deepEqual(events.slice(events.indexOf('put ' + latest)), [
    'put ' + latest, ...stableDownloads.map(key => 'copy ' + root + key), 'get ' + root + 'latest-mac.yml',
    'put ' + root + 'latest-mac.yml', 'get ' + root + 'latest.yml', 'put ' + root + 'latest.yml',
  ]);
  const restored = JSON.parse(objects.get(latest)!);
  assert.equal(restored.version, '0.1.0');
  assert.equal(restored.files.length, manifest.files.length);
  for (const file of manifest.files) {
    assert.deepEqual(restored.files.find((item: { name: string }) => item.name === file.name), JSON.parse(JSON.stringify(file)));
  }
  for (const [key, value] of before) if (key.startsWith(prefix)) assert.equal(objects.get(key), value);
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    assert.equal(objects.get(root + name), objects.get(prefix + name)!.replaceAll('OpenDesign-TV-', '0.1.0/OpenDesign-TV-'));
  }
});

test('rollback to the original 0.1.0 restores both sets of stable downloads from historical assets', async t => {
  const { root, objects, manifest, store } = existingChannel('OpenTV');
  objects.set(root + 'latest.json', JSON.stringify({ ...manifest, version: '0.1.1', tag: 'v0.1.1' }));
  await updatePointers(temp(t), { rollbackTo: '0.1.0', channel: 'stable', feedsOnly: false }, store);
  for (const suffix of ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64-setup.exe']) {
    const source = 'OpenTV-0.1.0-' + suffix;
    assert.equal(objects.get(root + 'latest/OpenDesign-TV-' + suffix), source);
    assert.equal(objects.get(root + 'latest/OpenTV-' + suffix), source);
  }
  for (const name of ['latest.yml', 'latest-mac.yml']) {
    const feed = parse(objects.get(root + name)!);
    assert.ok(feed.files.every((f: { url: string }) => f.url.startsWith('0.1.0/OpenTV-0.1.0-')));
  }
});

test('rollback refuses incomplete, corrupted, mixed-mode and forward targets without any writes', async t => {
  const { prefix, objects, events, store } = existingChannel();
  const options = { rollbackTo: '0.1.0', channel: 'stable', feedsOnly: false };
  for (const extra of [{ tag: 'v0.1.0' }, { percentage: 5 }, { feedsOnly: true }, { rollbackTo: '0.2.0' }]) {
    await assert.rejects(updatePointers(temp(t), { ...options, ...extra }, store));
  }
  const blockmap = installers[2] + '.blockmap';
  objects.set(prefix + blockmap, 'corrupt');
  await assert.rejects(updatePointers(temp(t), options, store), /checksum mismatch/);
  objects.delete(prefix + blockmap);
  await assert.rejects(updatePointers(temp(t), options, store), /Missing R2 object/);
  objects.set(prefix + sums, objects.get(prefix + sums)!.split('\n').filter(line => !line.endsWith(blockmap)).join('\n'));
  await assert.rejects(updatePointers(temp(t), options, store), /Incomplete updater payload/);
  assert.ok(events.every(event => !/^(put|copy) /.test(event)));
});

function githubRelease(manifest: ReturnType<typeof plan>): Release {
  return {
    id: 42, tag_name: manifest.tag, prerelease: manifest.channel === 'test', published_at: manifest.publishedAt,
    draft: false, immutable: false, body: 'Release notes',
    assets: manifest.files.map(({ name, sha256, size }, i) => ({ id: i + 1, name, size, digest: 'sha256:' + sha256 })),
  };
}

test('full, partial and installer-only GitHub releases recover just missing R2 files for sync, rollout and backfill', async t => {
  for (const keep of ['all', 'partial', 'installers']) {
    const { store, manifest, events, prefix, objects } = existingChannel();
    const release = githubRelease(manifest);
    const dir = temp(t);
    const files = join(dir, 'files');
    mkdirSync(files);
    release.assets = release.assets.filter(a => keep === 'all' || installers.includes(a.name) ||
      (keep === 'partial' && [sums, 'latest.yml'].includes(a.name)));
    for (const { name } of release.assets) writeFileSync(join(files, name), objects.get(prefix + name)!);
    const recovered = await completeRelease(release, files, undefined, async (url, path) => {
      assert.equal(url.origin, 'https://releases.open-design.ai');
      assert.ok(store.get(url.pathname.slice(1), path));
    });
    assert.equal(events.length, 11 - release.assets.length);
    assert.equal(recovered.files.length, 11);
    for (const file of recovered.files) assert.deepEqual(file, manifest.files.find(f => f.name === file.name));
    assert.deepEqual(prunePlan(release.assets).map(a => a.name),
      release.assets.filter(a => !installers.includes(a.name)).map(a => a.name));
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(recovered));
    await publish(recovered, dir, store, true, 20, keep === 'all');
    assert.equal(parse(objects.get('opentv/desktop/stable/latest.yml')!).stagingPercentage, 20);
    events.length = 0;
    await publish(recovered, dir, store, false);
    assert.equal(events.filter(e => e.startsWith('check ')).length, 11);
    assert.ok(!events.some(e => /^(put|copy) /.test(e)));
    objects.set(prefix + 'latest.yml', 'newer in R2');
    await assert.rejects(publish(recovered, dir, store, true, undefined, false), /Refusing to overwrite/);
  }
});

test('recovery rejects corrupt R2 files and checks retained GitHub digests against the versioned checksums', async t => {
  const { manifest, prefix, objects } = existingChannel();
  const release = githubRelease(manifest);
  release.assets = release.assets.filter(a => installers.includes(a.name));
  const files = temp(t);
  for (const { name } of release.assets) writeFileSync(join(files, name), objects.get(prefix + name)!);
  for (const corrupt of [sums, 'latest.yml', installers[2] + '.blockmap']) {
    await assert.rejects(completeRelease(release, files, undefined, async (url, path) => {
      writeFileSync(path, url.pathname.endsWith(corrupt) ? 'bad' : objects.get(url.pathname.slice(1))!);
    }), /SHA256SUMS|asset mismatch/);
  }
  await assert.rejects(completeRelease(release, files, undefined, async (url, path) => {
    const content = objects.get(url.pathname.slice(1))!;
    writeFileSync(path, url.pathname.endsWith(sums) ? content.replace(/^[a-f0-9]{64}/, '0'.repeat(64)) : content);
  }), /inconsistent/);
});

test('GitHub cleanup updates notes first, keeps installers on both channels and resumes without duplicate checksums', () => {
  const { release } = fixture([...installers, 'latest.yml', installers[2] + '.blockmap']);
  for (const prerelease of [true, false]) {
    const manifest = plan({ ...release, prerelease, tag_name: prerelease ? release.tag_name : 'v0.1.0' });
    const before = githubRelease(manifest);
    const current = structuredClone(before);
    current.body = 'Edited during sync';
    const writes: string[] = [];
    const request = (path: string, method = 'GET', input?: string) => {
      if (method === 'GET') return JSON.stringify(current);
      writes.push(method + ' ' + path);
      if (method === 'PATCH') current.body = JSON.parse(input!).body;
      else current.assets = current.assets.filter(a => 'assets/' + a.id !== path);
      return '';
    };
    pruneRelease(before, manifest, request);
    assert.deepEqual(writes, ['PATCH 42', 'DELETE assets/5', 'DELETE assets/6', 'DELETE assets/7']);
    assert.deepEqual(current.assets.map(a => a.name), installers);
    assert.match(current.body, /^Edited during sync\n\n## SHA-256/);
    assert.doesNotMatch(current.body, /latest.yml|blockmap|SHA256SUMS/);
    for (const asset of current.assets) assert.ok(current.body.includes(asset.digest.slice(7) + '  ' + asset.name));
    const stale = current.body.replace(/[a-f0-9]{64}/, '0'.repeat(64)).replaceAll('\n', '\r\n');
    assert.equal(installerNotes(stale, manifest), current.body);
    writes.length = 0;
    pruneRelease(current, manifest, request);
    assert.deepEqual(writes, []);
    assert.throws(() => pruneRelease(before, manifest, request), /Release changed/);
    assert.deepEqual(writes, []);
  }
});

test('cleanup is blocked on dry-run, opt-out, pointer-only and missing sync confirmation', t => {
  const env = { RUNNER_TEMP: temp(t), PRUNE_GITHUB: 'true', DRY_RUN: 'false', SYNCED: 'true' };
  for (const override of [{ DRY_RUN: 'true' }, { PRUNE_GITHUB: 'false' }, { POINTERS_ONLY: 'true' }, { SYNCED: '' }]) {
    const result = spawnSync(process.execPath, ['scripts/release/sync.ts', 'prune'], {
      encoding: 'utf8', env: { ...env, ...override },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cleanup requires a successful full sync/);
  }
});

test('automatic sync requires R2 configuration while a manual backfill can still skip it', t => {
  const upload = (required: boolean) => spawnSync(process.execPath, ['scripts/release/sync.ts', 'upload'], {
    encoding: 'utf8', env: { RUNNER_TEMP: temp(t), DRY_RUN: 'false', REQUIRE_SYNC: String(required) },
  });
  const required = upload(true);
  assert.notEqual(required.status, 0);
  assert.match(required.stderr, /Missing R2 configuration/);
  const manual = upload(false);
  assert.equal(manual.status, 0);
  assert.match(manual.stdout, /R2 skipped/);
});

test('sync requires explicit replacement permission and checks the upload result before cleanup or delivery', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release-sync.yml', import.meta.url), 'utf8'));
  for (const event of ['workflow_call', 'workflow_dispatch']) {
    assert.equal(workflow.on[event].inputs.replace_existing.default, false);
  }
  const { env, steps } = workflow.jobs.sync;
  assert.match(env.REPLACE_EXISTING, /inputs.replace_existing/);
  assert.match(env.REQUIRE_SYNC, /inputs.require_sync/);
  const upload = steps.findIndex((step: { id?: string }) => step.id === 'upload');
  assert.match(steps[upload + 1].if, /REQUIRE_SYNC == 'true'.*steps.upload.outputs.synced != 'true'/);
  assert.match(steps[upload + 1].run, /exit 1/);
});
