import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyMediaCache(hit: boolean) {
  const files = readdirSync('.media', { recursive: true, withFileTypes: true });
  const hashes = files.filter(file => !file.isDirectory()).map(file => {
    assert(file.isFile());
    const path = join(file.parentPath, file.name);
    return createHash('sha256').update(readFileSync(path)).digest('hex') + '  ' + path;
  }).sort().join('\n');
  if (hit) assert.equal(hashes, readFileSync('media.sha256', 'utf8'), 'Media cache checksum mismatch');
  assert.equal(readFileSync('.media/platform', 'utf8').trim(), process.platform + '-' + process.arch);
  assert.deepEqual(readFileSync('.media/MEDIA.txt'), readFileSync('scripts/MEDIA.txt'));
  const recipe = readFileSync('scripts/media.sh', 'utf8');
  assert.equal(readFileSync('.media/sources/media.sh', 'utf8'), recipe);
  const sources = [...recipe.matchAll(/^fetch (\S+) ([a-f0-9]{64}) /gm)].map(([, name, sha]) => `${sha}  ${name}`);
  assert.ok(sources.length > 0, 'No pinned sources in media recipe');
  const bundled = readFileSync('.media/SOURCES.txt', 'utf8').trim().split('\n').map(line => line.split('  ', 2).join('  '));
  assert.deepEqual(bundled, sources, 'Bundled media sources differ from pinned recipe');
  if (!hit) writeFileSync('media.sha256', hashes);
}

if (import.meta.main) verifyMediaCache(process.env.CACHE_HIT === 'true');
