// Adds board search's whitening (src/search/whiten.ts) to a search index
// that's already live, without rebuilding its bundle: reads the manifest
// and vectors the clients read, builds the whitening, and writes it with a
// manifest that points at it into media/search-cache/. The next
// `npm run index` builds it anyway; this is for an index built elsewhere.
//
//   node scripts/search-whiten.ts [--manifest <url>] [--upload]
//
// --manifest defaults to the live one (VITE_MEDIA_URL). --upload sends the
// whitening and then the new manifest to the media Worker (needs
// MEDIA_ADMIN_TOKEN). The bundle and vectors keep their keys.

import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type SearchManifest, unpackVectors, vectorBytes } from '../src/search/bundle.ts';
import { buildWhitening, packWhitening } from '../src/search/whiten.ts';
import { arg } from './lib/ffmpeg.ts';

if (fs.existsSync('.env.local')) process.loadEnvFile('.env.local');
const base = process.env.VITE_MEDIA_URL?.replace(/\/$/, '');
const manifestUrl = arg('manifest', base ? `${base}/media/search/manifest.json` : '');
if (!manifestUrl) throw new Error('no manifest: pass --manifest or set VITE_MEDIA_URL');
const root = new URL('../../', manifestUrl);

const m = (await (await fetch(manifestUrl, { cache: 'no-cache' })).json()) as SearchManifest;
if (!m.vectors) throw new Error('the index has no vectors');
const res = await fetch(new URL(m.vectors, root));
if (!res.ok) throw new Error(`vectors: HTTP ${res.status}`);
const t0 = performance.now();
const w = buildWhitening(unpackVectors(await vectorBytes(res, m.vectorsEncoding), m.count, m.dims));
const lda = packWhitening(w);
const gz = gzipSync(lda, { level: 9 });
const key = `media/search/${createHash('sha256').update(lda).digest('hex').slice(0, 16)}.lda`;
const next: SearchManifest = { ...m, whitening: key, whiteningEncoding: 'gzip' };
console.log(`whitening for ${m.count} clips × ${m.dims} in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${(gz.byteLength / 1e6).toFixed(1)} MB gzipped, ${key}`);

const out = path.resolve('media/search-cache');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, path.basename(key)), gz);
fs.writeFileSync(path.join(out, 'manifest.next.json'), JSON.stringify(next, null, 1));
console.log(`  wrote ${path.relative(process.cwd(), out)}/{${path.basename(key)},manifest.next.json}`);

if (process.argv.includes('--upload')) {
  const token = process.env.MEDIA_ADMIN_TOKEN;
  if (!base || !token) throw new Error('--upload needs VITE_MEDIA_URL and MEDIA_ADMIN_TOKEN');
  const put = async (k: string, body: Uint8Array<ArrayBuffer> | string, type: string) => {
    const r = await fetch(`${base}/${k}`, { method: 'PUT', body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': type } });
    if (!r.ok) throw new Error(`${k}: HTTP ${r.status} ${await r.text()}`);
    console.log(`  uploaded ${k}`);
  };
  // The manifest last, so a failed run never goes live.
  await put(key, gz, 'application/octet-stream');
  await put('media/search/manifest.json', JSON.stringify(next), 'application/json');
}
