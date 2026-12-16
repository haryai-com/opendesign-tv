import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_CHANNELS = ['release', 'pr'] as const;
export type CacheChannel = (typeof ALLOWED_CHANNELS)[number];

export const ALLOWED_NAMESPACES = ['media', 'electron', 'npm'] as const;
export type CacheNamespace = (typeof ALLOWED_NAMESPACES)[number];

export interface CacheManifest {
  version: 1;
  channel: CacheChannel;
  namespace: CacheNamespace;
  key: string;
  sha256: string;
  archiveBySha256?: true;
  size: number;
  paths: string[];
  commit: string;
  ref: string;
  createdAt: string;
}

export interface CacheBackend {
  get(key: string, destPath: string): Promise<boolean>;
  put(key: string, srcPath: string, contentType: string): Promise<'uploaded' | 'exists'>;
}

const SAFE_KEY_RE = /^[A-Za-z0-9._-]+$/;

export function assertValidChannel(value: string): CacheChannel {
  if ((ALLOWED_CHANNELS as readonly string[]).includes(value)) {
    return value as CacheChannel;
  }
  throw new Error(`Invalid cache channel "${value}". Expected one of: ${ALLOWED_CHANNELS.join(', ')}`);
}

export function assertValidNamespace(value: string): CacheNamespace {
  if ((ALLOWED_NAMESPACES as readonly string[]).includes(value)) {
    return value as CacheNamespace;
  }
  throw new Error(`Invalid cache namespace "${value}". Expected one of: ${ALLOWED_NAMESPACES.join(', ')}`);
}

export function assertValidCacheKey(key: string): string {
  if (!key || key.length > 200 || !SAFE_KEY_RE.test(key) || key.includes('..')) {
    throw new Error(`Invalid cache key "${key}". Must match ${SAFE_KEY_RE} without ".."`);
  }
  return key;
}

export function assertSafeRelativePath(p: string): string {
  const cleaned = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || isAbsolute(p)) {
    throw new Error(`Cache path must be relative to baseDir: "${p}"`);
  }
  const normalized = normalize(cleaned).replace(/\\/g, '/');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Unsafe cache path (escapes baseDir): "${p}"`);
  }
  return normalized;
}

export function objectKeys(channel: CacheChannel, namespace: CacheNamespace, key: string) {
  assertValidChannel(channel);
  assertValidNamespace(namespace);
  assertValidCacheKey(key);
  const prefix = `${channel}/${namespace}/v1/${key}`;
  return {
    prefix,
    archiveKey: `${prefix}/archive.tar.gz`,
    manifestKey: `${prefix}/manifest.json`,
  };
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

export function createAwsR2Backend(bucket: string, endpoint: string, env: NodeJS.ProcessEnv = process.env): CacheBackend {
  const awsEnv: NodeJS.ProcessEnv = {
    ...env,
    AWS_REQUEST_CHECKSUM_CALCULATION: env.AWS_REQUEST_CHECKSUM_CALCULATION || 'when_required',
    AWS_EC2_METADATA_DISABLED: 'true',
  };

  function runAws(operation: string, key: string, extraArgs: string[]) {
    const result = spawnSync(
      'aws',
      ['s3api', operation, '--bucket', bucket, '--key', key, '--endpoint-url', endpoint, '--region', 'auto', '--output', 'json', ...extraArgs],
      { encoding: 'utf8', env: awsEnv },
    );
    if (result.error) throw result.error;
    return result;
  }

  return {
    async get(key, destPath) {
      const result = runAws('get-object', key, [destPath]);
      if (result.status === 0) return true;
      if (/\(NoSuchKey\)|\(404\)|Not Found/.test(result.stderr)) {
        rmSync(destPath, { force: true });
        return false;
      }
      throw new Error(`R2 get-object failed for ${key}: ${result.stderr.trim() || result.status}`);
    },
    async put(key, srcPath, contentType) {
      const result = runAws('put-object', key, [
        '--body', srcPath,
        '--content-type', contentType,
        '--cache-control', 'public, max-age=31536000, immutable',
        '--if-none-match', '*',
      ]);
      if (result.status === 0) return 'uploaded';
      if (/\(PreconditionFailed\)|\(412\)/.test(result.stderr)) {
        return 'exists';
      }
      throw new Error(`R2 put-object failed for ${key}: ${result.stderr.trim() || result.status}`);
    },
  };
}

export function createPublicReadBackend(publicOrigin: string): CacheBackend {
  const origin = publicOrigin.replace(/\/+$/, '');
  return {
    async get(key, destPath) {
      const url = `${origin}/${key}`;
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(120_000),
      });
      if (response.status === 404) return false;
      if (!response.ok) {
        throw new Error(`Public R2 GET failed for ${url} (HTTP ${response.status})`);
      }
      const buf = Buffer.from(await response.arrayBuffer());
      writeFileSync(destPath, buf);
      return true;
    },
    async put() {
      throw new Error('Public read backend does not support writes');
    },
  };
}

export function resolveReadBackend(env: NodeJS.ProcessEnv = process.env): CacheBackend | null {
  if (env.R2_CACHE_PUBLIC_ORIGIN?.trim()) {
    return createPublicReadBackend(env.R2_CACHE_PUBLIC_ORIGIN.trim());
  }
  const bucket = env.R2_CACHE_BUCKET?.trim();
  const endpoint = env.R2_CACHE_ENDPOINT?.trim();
  const ak = env.AWS_ACCESS_KEY_ID?.trim();
  const sk = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (bucket && endpoint && ak && sk) {
    return createAwsR2Backend(bucket, endpoint, env);
  }
  return null;
}

export function resolveWriteBackend(env: NodeJS.ProcessEnv = process.env): CacheBackend | null {
  const bucket = env.R2_CACHE_BUCKET?.trim();
  const endpoint = env.R2_CACHE_ENDPOINT?.trim();
  const ak = env.AWS_ACCESS_KEY_ID?.trim();
  const sk = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (bucket && endpoint && ak && sk) {
    return createAwsR2Backend(bucket, endpoint, env);
  }
  return null;
}

function resolveTarCommand(): string {
  if (process.platform === 'win32') {
    const systemTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(systemTar)) return systemTar;
  }
  return 'tar';
}

function runTar(args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const result = spawnSync(resolveTarCommand(), args, {
    encoding: 'utf8',
    env: { ...env, GZIP: env.GZIP || '-1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar ${args.join(' ')} failed (${result.status}): ${result.stderr.trim()}`);
  }
}

export interface RestoreOptions {
  channel: CacheChannel;
  namespace: CacheNamespace;
  key: string;
  baseDir: string;
  backend: CacheBackend;
}

export async function restoreCache(opts: RestoreOptions): Promise<{ hit: boolean; reason?: string; manifest?: CacheManifest }> {
  const { prefix, archiveKey, manifestKey } = objectKeys(opts.channel, opts.namespace, opts.key);
  const work = mkdtempSync(join(tmpdir(), 'opentv-r2-restore-'));
  try {
    const manifestPath = join(work, 'manifest.json');
    const foundManifest = await opts.backend.get(manifestKey, manifestPath);
    if (!foundManifest) {
      return { hit: false, reason: 'manifest-not-found' };
    }

    let manifest: CacheManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as CacheManifest;
    } catch {
      return { hit: false, reason: 'manifest-invalid-json' };
    }

    if (
      manifest.version !== 1 ||
      manifest.channel !== opts.channel ||
      manifest.namespace !== opts.namespace ||
      manifest.key !== opts.key ||
      typeof manifest.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
      typeof manifest.size !== 'number' ||
      !Number.isFinite(manifest.size) ||
      manifest.size <= 0
    ) {
      return { hit: false, reason: 'manifest-invalid-fields' };
    }

    const archivePath = join(work, 'archive.tar.gz');
    // Older manifests used a fixed object name. Never accept arbitrary paths from a manifest.
    const archive = manifest.archiveBySha256 ? `${prefix}/${manifest.sha256}.tar.gz` : archiveKey;
    const foundArchive = await opts.backend.get(archive, archivePath);
    if (!foundArchive) {
      return { hit: false, reason: 'archive-not-found' };
    }

    const actualSize = statSync(archivePath).size;
    if (actualSize !== manifest.size) {
      return { hit: false, reason: `size-mismatch:${actualSize}!=${manifest.size}` };
    }

    const actualSha = await sha256File(archivePath);
    if (actualSha !== manifest.sha256) {
      return { hit: false, reason: 'sha256-mismatch' };
    }

    const absBase = resolve(opts.baseDir);
    mkdirSync(absBase, { recursive: true });
    runTar(['-xzf', archivePath, '-C', absBase]);
    return { hit: true, manifest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export interface SaveOptions {
  channel: CacheChannel;
  namespace: CacheNamespace;
  key: string;
  baseDir: string;
  paths: string[];
  backend: CacheBackend;
  commit?: string;
  ref?: string;
}

export async function saveCache(opts: SaveOptions): Promise<{ status: 'uploaded' | 'exists' | 'empty'; manifest?: CacheManifest }> {
  const { prefix, manifestKey } = objectKeys(opts.channel, opts.namespace, opts.key);
  const absBase = resolve(opts.baseDir);
  const safePaths = opts.paths.map(assertSafeRelativePath);
  const existingPaths = safePaths.filter((rel) => existsSync(join(absBase, rel)));
  if (existingPaths.length === 0) {
    return { status: 'empty' };
  }

  const work = mkdtempSync(join(tmpdir(), 'opentv-r2-save-'));
  try {
    const manifestPath = join(work, 'manifest.json');
    if (await opts.backend.get(manifestKey, manifestPath)) return { status: 'exists' };

    const archivePath = join(work, 'archive.tar.gz');
    runTar(['-czf', archivePath, '-C', absBase, ...existingPaths]);
    const size = statSync(archivePath).size;
    const sha256 = await sha256File(archivePath);
    const manifest: CacheManifest = {
      version: 1,
      channel: opts.channel,
      namespace: opts.namespace,
      key: opts.key,
      sha256,
      archiveBySha256: true,
      size,
      paths: existingPaths,
      commit: opts.commit || '',
      ref: opts.ref || '',
      createdAt: new Date().toISOString(),
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    // Each writer publishes its exact bytes before racing for the single immutable manifest.
    // A retry after an interrupted upload can safely produce a different tarball.
    const archiveKey = `${prefix}/${sha256}.tar.gz`;
    if (await opts.backend.put(archiveKey, archivePath, 'application/gzip') === 'exists') {
      const existing = join(work, 'existing.tar.gz');
      if (!await opts.backend.get(archiveKey, existing) ||
          statSync(existing).size !== size || await sha256File(existing) !== sha256) {
        throw new Error('Existing cache archive does not match its digest. Refusing to publish the manifest.');
      }
    }
    const status = await opts.backend.put(manifestKey, manifestPath, 'application/json');
    return status === 'exists' ? { status } : { status, manifest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function writeGitHubOutput(entries: Record<string, string>, env: NodeJS.ProcessEnv = process.env): void {
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}\n`).join('');
  appendFileSync(outputPath, lines);
}

interface ParsedCliArgs {
  command: 'restore' | 'save';
  channel: CacheChannel;
  namespace: CacheNamespace;
  key: string;
  baseDir: string;
  paths: string[];
  strict: boolean;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[0];
  if (command !== 'restore' && command !== 'save') {
    throw new Error('Usage: node scripts/ci/r2-cache.ts <restore|save> --channel <release|pr> --namespace <media|electron|npm> --key <key> [--base-dir <dir>] [--path <rel>]... [--strict]');
  }
  let channel = '';
  let namespace = '';
  let key = '';
  let baseDir = '.';
  const paths: string[] = [];
  let strict = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--strict') {
      strict = true;
      continue;
    }
    const next = argv[++i];
    if (!next) throw new Error(`Missing value for ${arg}`);
    switch (arg) {
      case '--channel': channel = next; break;
      case '--namespace': namespace = next; break;
      case '--key': key = next; break;
      case '--base-dir': baseDir = next; break;
      case '--path': paths.push(next); break;
      default: throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return {
    command,
    channel: assertValidChannel(channel),
    namespace: assertValidNamespace(namespace),
    key: assertValidCacheKey(key),
    baseDir,
    paths,
    strict,
  };
}

export async function runCacheCli(argv: string[]) {
  const args = parseCliArgs(argv);
  if (args.command === 'restore') {
    const backend = resolveReadBackend(process.env);
    if (!backend) {
      console.log(`R2 cache restore skipped (${args.channel}/${args.namespace}/${args.key}): R2 cache not configured.`);
      writeGitHubOutput({ 'cache-hit': 'false', 'r2-configured': 'false' });
      return;
    }
    try {
      const result = await restoreCache({
        channel: args.channel,
        namespace: args.namespace,
        key: args.key,
        baseDir: args.baseDir,
        backend,
      });
      if (result.hit) {
        console.log(`R2 cache hit: ${args.channel}/${args.namespace}/v1/${args.key} (${result.manifest?.size ?? 0} bytes, sha256=${result.manifest?.sha256.slice(0, 12)})`);
        writeGitHubOutput({ 'cache-hit': 'true', 'r2-configured': 'true' });
      } else {
        console.log(`R2 cache miss: ${args.channel}/${args.namespace}/v1/${args.key} (${result.reason})`);
        writeGitHubOutput({ 'cache-hit': 'false', 'r2-configured': 'true' });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (args.strict) throw err;
      console.warn(`::warning::R2 cache restore failed (${msg}); falling back to uncached build.`);
      writeGitHubOutput({ 'cache-hit': 'false', 'r2-configured': 'true' });
    }
    return;
  }

  // save
  const backend = resolveWriteBackend(process.env);
  if (!backend) {
    console.log(`R2 cache save skipped (${args.channel}/${args.namespace}/${args.key}): write credentials not configured.`);
    return;
  }
  if (args.paths.length === 0) {
    throw new Error('save requires at least one --path');
  }
  try {
    const result = await saveCache({
      channel: args.channel,
      namespace: args.namespace,
      key: args.key,
      baseDir: args.baseDir,
      paths: args.paths,
      backend,
      commit: process.env.GITHUB_SHA,
      ref: process.env.GITHUB_REF,
    });
    if (result.status === 'empty') {
      console.log(`R2 cache save skipped (${args.channel}/${args.namespace}/${args.key}): no matching paths found.`);
    } else if (result.status === 'exists') {
      console.log(`R2 cache already populated (write-once): ${args.channel}/${args.namespace}/v1/${args.key}`);
    } else {
      console.log(`R2 cache saved: ${args.channel}/${args.namespace}/v1/${args.key} (${result.manifest?.size ?? 0} bytes, sha256=${result.manifest?.sha256.slice(0, 12)})`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (args.strict) throw err;
    console.warn(`::warning::R2 cache save failed (${msg}); continuing without failing build.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCacheCli(process.argv.slice(2));
}
