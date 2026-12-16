import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertSafeRelativePath,
  assertValidCacheKey,
  assertValidChannel,
  assertValidNamespace,
  createPublicReadBackend,
  objectKeys,
  parseCliArgs,
  resolveReadBackend,
  resolveWriteBackend,
  restoreCache,
  saveCache,
  type CacheBackend,
  type SaveOptions,
} from '../scripts/ci/r2-cache.ts';

function memoryBackend(): { backend: CacheBackend; objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  const backend: CacheBackend = {
    async get(key, destPath) {
      const data = objects.get(key);
      if (!data) return false;
      writeFileSync(destPath, data);
      return true;
    },
    async put(key, srcPath) {
      if (objects.has(key)) return 'exists';
      objects.set(key, readFileSync(srcPath));
      return 'uploaded';
    },
  };
  return { backend, objects };
}

test('key, channel, namespace, and path validation rejects unsafe inputs', () => {
  assert.equal(assertValidChannel('release'), 'release');
  assert.equal(assertValidChannel('pr'), 'pr');
  assert.throws(() => assertValidChannel('staging'));

  assert.equal(assertValidNamespace('media'), 'media');
  assert.equal(assertValidNamespace('electron'), 'electron');
  assert.throws(() => assertValidNamespace('other'));

  assert.equal(assertValidCacheKey('macos-15-arm64-abc123'), 'macos-15-arm64-abc123');
  assert.throws(() => assertValidCacheKey('../escape'));
  assert.throws(() => assertValidCacheKey('a/b'));

  assert.equal(assertSafeRelativePath('desktop/.media'), 'desktop/.media');
  assert.throws(() => assertSafeRelativePath('/etc/passwd'));
  assert.throws(() => assertSafeRelativePath('../outside'));
  assert.throws(() => assertSafeRelativePath('a/../../outside'));

  assert.deepEqual(objectKeys('release', 'media', 'k1'), {
    prefix: 'release/media/v1/k1',
    archiveKey: 'release/media/v1/k1/archive.tar.gz',
    manifestKey: 'release/media/v1/k1/manifest.json',
  });
});

test('saveCache and restoreCache round-trip files and honor write-once semantics', async () => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-src-'));
  const dstRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-dst-'));
  try {
    mkdirSync(join(srcRoot, 'desktop', '.media'), { recursive: true });
    writeFileSync(join(srcRoot, 'desktop', '.media', 'platform'), 'darwin-arm64\n');
    writeFileSync(join(srcRoot, 'desktop', 'media.sha256'), 'deadbeef  .media/platform\n');

    const { backend, objects } = memoryBackend();
    const first = await saveCache({
      channel: 'release',
      namespace: 'media',
      key: 'macos-15-arm64-hash1',
      baseDir: srcRoot,
      paths: ['desktop/.media', 'desktop/media.sha256'],
      backend,
      commit: 'abc1234',
      ref: 'refs/heads/main',
    });
    assert.equal(first.status, 'uploaded');
    assert.ok(first.manifest);
    assert.equal(objects.size, 2);

    // Second save to the same content-addressed key must not overwrite (write-once).
    const second = await saveCache({
      channel: 'release',
      namespace: 'media',
      key: 'macos-15-arm64-hash1',
      baseDir: srcRoot,
      paths: ['desktop/.media', 'desktop/media.sha256'],
      backend,
    });
    assert.equal(second.status, 'exists');

    const restored = await restoreCache({
      channel: 'release',
      namespace: 'media',
      key: 'macos-15-arm64-hash1',
      baseDir: dstRoot,
      backend,
    });
    assert.equal(restored.hit, true);
    assert.equal(readFileSync(join(dstRoot, 'desktop', '.media', 'platform'), 'utf8'), 'darwin-arm64\n');
    assert.equal(readFileSync(join(dstRoot, 'desktop', 'media.sha256'), 'utf8'), 'deadbeef  .media/platform\n');
  } finally {
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(dstRoot, { recursive: true, force: true });
  }
});

test('restoreCache fails closed on sha256 mismatch or missing manifest', async () => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-corrupt-src-'));
  const dstRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-corrupt-dst-'));
  try {
    mkdirSync(join(srcRoot, 'data'), { recursive: true });
    writeFileSync(join(srcRoot, 'data', 'a.txt'), 'hello');

    const { backend, objects } = memoryBackend();
    const miss = await restoreCache({
      channel: 'release',
      namespace: 'electron',
      key: 'missing-key',
      baseDir: dstRoot,
      backend,
    });
    assert.equal(miss.hit, false);
    assert.equal(miss.reason, 'manifest-not-found');

    const saved = await saveCache({
      channel: 'release',
      namespace: 'electron',
      key: 'corrupt-key',
      baseDir: srcRoot,
      paths: ['data'],
      backend,
    });

    // Flip one byte in the archive while preserving size.
    const archiveKey = `release/electron/v1/corrupt-key/${saved.manifest!.sha256}.tar.gz`;
    const raw = Buffer.from(objects.get(archiveKey)!);
    raw[raw.length - 1] ^= 0xff;
    objects.set(archiveKey, raw);

    const bad = await restoreCache({
      channel: 'release',
      namespace: 'electron',
      key: 'corrupt-key',
      baseDir: dstRoot,
      backend,
    });
    assert.equal(bad.hit, false);
    assert.equal(bad.reason, 'sha256-mismatch');

    // Existing R2 caches still have the fixed archive name and no format flag.
    raw[raw.length - 1] ^= 0xff;
    const legacy = objectKeys('release', 'electron', 'corrupt-key');
    objects.set(legacy.archiveKey, raw);
    objects.set(legacy.manifestKey, Buffer.from(JSON.stringify({ ...saved.manifest, archiveBySha256: undefined })));
    assert.equal((await restoreCache({
      channel: 'release', namespace: 'electron', key: 'corrupt-key', baseDir: dstRoot, backend,
    })).hit, true);
  } finally {
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(dstRoot, { recursive: true, force: true });
  }
});

test('createPublicReadBackend restores over HTTPS/HTTP without AWS credentials', async () => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-http-src-'));
  const dstRoot = mkdtempSync(join(tmpdir(), 'opentv-r2-http-dst-'));
  const { backend, objects } = memoryBackend();

  mkdirSync(join(srcRoot, 'bin'), { recursive: true });
  writeFileSync(join(srcRoot, 'bin', 'tool'), 'binary-content');
  await saveCache({
    channel: 'release',
    namespace: 'media',
    key: 'linux-x64-test',
    baseDir: srcRoot,
    paths: ['bin'],
    backend,
  });

  const server = createServer((req, res) => {
    const key = (req.url || '').replace(/^\/+/, '');
    const data = objects.get(key);
    if (!data) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(data);
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const pub = createPublicReadBackend(`http://127.0.0.1:${addr.port}`);
    const hit = await restoreCache({
      channel: 'release',
      namespace: 'media',
      key: 'linux-x64-test',
      baseDir: dstRoot,
      backend: pub,
    });
    assert.equal(hit.hit, true);
    assert.equal(readFileSync(join(dstRoot, 'bin', 'tool'), 'utf8'), 'binary-content');

    const miss = await restoreCache({
      channel: 'release',
      namespace: 'media',
      key: 'nonexistent',
      baseDir: dstRoot,
      backend: pub,
    });
    assert.equal(miss.hit, false);
  } finally {
    server.close();
    rmSync(srcRoot, { recursive: true, force: true });
    rmSync(dstRoot, { recursive: true, force: true });
  }
});

test('resolveReadBackend/resolveWriteBackend degrade cleanly when unconfigured and CLI parses flags', () => {
  assert.equal(resolveReadBackend({}), null);
  assert.equal(resolveWriteBackend({ R2_CACHE_PUBLIC_ORIGIN: 'https://cache.example.com' }), null);
  assert.ok(resolveReadBackend({ R2_CACHE_PUBLIC_ORIGIN: 'https://cache.example.com' }));

  const parsed = parseCliArgs([
    'save',
    '--channel', 'release',
    '--namespace', 'media',
    '--key', 'ubuntu-24.04-x64-deadbeef',
    '--base-dir', '.',
    '--path', 'desktop/.media',
    '--path', 'desktop/media.sha256',
  ]);
  assert.equal(parsed.command, 'save');
  assert.equal(parsed.channel, 'release');
  assert.equal(parsed.namespace, 'media');
  assert.deepEqual(parsed.paths, ['desktop/.media', 'desktop/media.sha256']);
});

test('an interrupted upload cannot leave the next manifest pointing to stale bytes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'opentv-cache-interrupted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { backend } = memoryBackend();
  const options: SaveOptions = { channel: 'release', namespace: 'electron', key: 'retry', baseDir: root, paths: ['file'], backend };
  writeFileSync(join(root, 'file'), 'old');
  await assert.rejects(saveCache({
    ...options,
    backend: { ...backend, async put(key, path, type) {
      if (key.endsWith('manifest.json')) throw new Error('interrupted');
      return backend.put(key, path, type);
    } },
  }), /interrupted/);
  writeFileSync(join(root, 'file'), 'replacement');
  assert.equal((await saveCache(options)).status, 'uploaded');
  const dest = join(root, 'dest');
  assert.equal((await restoreCache({ ...options, baseDir: dest })).hit, true);
  assert.equal(readFileSync(join(dest, 'file'), 'utf8'), 'replacement');
});

test('concurrent cache writers publish only the winning manifest and its own archive', async t => {
  const root = mkdtempSync(join(tmpdir(), 'opentv-cache-race-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { backend } = memoryBackend();
  const options: SaveOptions = { channel: 'release', namespace: 'media', key: 'race', baseDir: root, paths: ['file'], backend };
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  writeFileSync(join(root, 'file'), 'slow');
  const slow = saveCache({ ...options, commit: 'slow', backend: {
    ...backend,
    async put(key, path, type) {
      if (key.endsWith('manifest.json')) {
        started.resolve();
        await resume.promise;
      }
      return backend.put(key, path, type);
    },
  } });
  await started.promise;
  writeFileSync(join(root, 'file'), 'fast');
  const fast = await saveCache({ ...options, commit: 'fast' });
  resume.resolve();
  assert.equal((await slow).status, 'exists');
  assert.equal(fast.status, 'uploaded');
  const dest = join(root, 'dest');
  const restored = await restoreCache({ ...options, baseDir: dest });
  assert.equal(restored.hit, true);
  assert.equal(restored.manifest?.commit, 'fast');
  assert.equal(readFileSync(join(dest, 'file'), 'utf8'), 'fast');
});

test('an existing archive must match its digest before a writer can publish a manifest', async t => {
  const root = mkdtempSync(join(tmpdir(), 'opentv-cache-existing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'file'), 'payload');
  const { backend, objects } = memoryBackend();
  const opts: SaveOptions = { channel: 'release', namespace: 'npm', key: 'digest', baseDir: root, paths: ['file'], backend };
  const { manifestKey } = objectKeys(opts.channel, opts.namespace, opts.key);
  for (const corrupt of [true, false]) {
    const write = saveCache({ ...opts, backend: {
      ...backend,
      async put(key, path, type) {
        if (key === manifestKey) return backend.put(key, path, type);
        const bytes = readFileSync(path);
        if (corrupt) bytes[0] ^= 1;
        objects.set(key, bytes);
        return 'exists';
      },
    } });
    if (corrupt) {
      await assert.rejects(write, /does not match its digest/);
      assert.equal(objects.has(manifestKey), false);
    } else {
      assert.equal((await write).status, 'uploaded');
    }
  }
});
