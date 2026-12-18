// How well board search (/board in the Feed) finds clips that fit a board,
// measured on boards made from a search index. Run it before and after
// changing BOARD_FIT, the whitening or the strands:
//
//   node scripts/board-eval.ts [--manifest <url|path>] [--boards 16] [--seed 7]
//                              [--tags 0.3] [--strand 0.7] [--ridge 3] [--frames]
//
// --manifest defaults to the live index (VITE_MEDIA_URL), cached in
// media/search-cache/. The local library is too small to say anything.
//
// Each board is 12 clips from 12 different project pages sharing a label:
// a tag ("theme", like visual:wireframe), two unrelated tags 6 + 6 ("mix"),
// or a studio. A good result is a clip with the label from a page that's
// not on the board, so near-copies of the board's own clips can't flatter a
// method. Per board kind it prints the share of the top 50 with the label
// (p50), the share of all such clips found in the top 500 (r500), and for
// mixes how evenly the two show up in the top 50 (balance: the rarer over
// the commoner). The labels are AI tags and studios, so read differences
// under about 0.02 as noise; for the tag share of the score, a theme's own
// tag is hidden from the board, or it would find itself.
//
// Methods: "mean" is the cosine to the board's mean vector, as a baseline;
// "centred" is the engine without the whitening (what clients run until
// it's fetched); "engine" is the engine as shipped. --frames also runs each
// mix with its two halves in two frames, as someone grouping a board would.

import fs from 'node:fs';
import path from 'node:path';
import { type PackedVectors, type SearchBundle, type SearchManifest, unpackVectors, vectorBytes } from '../src/search/bundle.ts';
import { BOARD_FIT, type BoardItem, emptyQuery, SearchIndex } from '../src/search/engine.ts';
import { buildWhitening, packWhitening, RIDGE, unpackWhitening, type Whitening } from '../src/search/whiten.ts';
import { arg } from './lib/ffmpeg.ts';

if (fs.existsSync('.env.local')) process.loadEnvFile('.env.local');
const base = process.env.VITE_MEDIA_URL?.replace(/\/$/, '');
const manifestAt = arg('manifest', base ? `${base}/media/search/manifest.json` : 'public/media/search/manifest.json');
const BOARDS = Number(arg('boards', '16'));
const SEED = Number(arg('seed', '7'));
const ridge = Number(arg('ridge', String(RIDGE)));
BOARD_FIT.tags = Number(arg('tags', String(BOARD_FIT.tags)));
BOARD_FIT.strand = Number(arg('strand', String(BOARD_FIT.strand)));
const withFrames = process.argv.includes('--frames');

// ---- the index ---------------------------------------------------------------------

const cache = path.resolve('media/search-cache');
fs.mkdirSync(cache, { recursive: true });
const remote = /^https?:/.test(manifestAt);
async function bytes(key: string, encoding?: 'gzip'): Promise<ArrayBuffer> {
  if (!remote) {
    const b = fs.readFileSync(path.join(path.dirname(manifestAt), path.basename(key)));
    return vectorBytes(new Response(b), encoding);
  }
  const file = path.join(cache, path.basename(key));
  if (!fs.existsSync(file)) {
    const r = await fetch(new URL(key, new URL('../../', manifestAt)));
    if (!r.ok) throw new Error(`${key}: HTTP ${r.status}`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  return vectorBytes(new Response(fs.readFileSync(file)), encoding);
}
const m = JSON.parse(remote ? await (await fetch(manifestAt, { cache: 'no-cache' })).text() : fs.readFileSync(manifestAt, 'utf8')) as SearchManifest;
if (!m.vectors) throw new Error('the index has no vectors');
const bundle = JSON.parse(new TextDecoder().decode(await bytes(m.bundle))) as SearchBundle;
const packed: PackedVectors = unpackVectors(await bytes(m.vectors, m.vectorsEncoding), m.count, m.dims);
// The index's own whitening when it has one at this ridge; else built here once.
let whitening: Whitening;
if (m.whitening && ridge === RIDGE) whitening = unpackWhitening(await bytes(m.whitening, m.whiteningEncoding), m.dims);
else {
  const file = path.join(cache, `${path.basename(m.vectors, '.vec')}-r${ridge}.lda`);
  if (fs.existsSync(file)) {
    const b = fs.readFileSync(file);
    whitening = unpackWhitening(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), m.dims);
  } else {
    const t0 = performance.now();
    whitening = buildWhitening(packed, ridge);
    fs.writeFileSync(file, packWhitening(whitening));
    console.log(`built the whitening (ridge ${ridge}) in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  }
}

const docs = bundle.docs;
const N = docs.length;
const D = m.dims;
const index = new SearchIndex(bundle, packed);
index.setPool(docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: d.added })));
const rowOf = new Map(docs.map((d, i) => [d.id, i]));
const pageOf = Int32Array.from(docs, (d) => d.page);
const studiosOf = docs.map((d) => bundle.pages[d.page]?.studios ?? []);
const tagSet = docs.map((d) => new Set(d.tags));

// ---- boards ------------------------------------------------------------------------

function mulberry32(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const shuffle = <T>(xs: T[]) => {
  const o = [...xs];
  for (let i = o.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [o[i], o[j]] = [o[j], o[i]];
  }
  return o;
};
// One clip each from `k` different pages.
function pick(from: number[], k: number): number[] | null {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const i of shuffle(from)) {
    if (seen.has(pageOf[i])) continue;
    seen.add(pageOf[i]);
    out.push(i);
    if (out.length === k) return out;
  }
  return null;
}

interface Board {
  kind: 'theme' | 'mix' | 'studio';
  name: string;
  clips: number[];
  // Each clip's frame, for --frames.
  frames?: (string | null)[];
  // 0: not a fit; 1 or 2: which label it has.
  label: (i: number) => number;
  // Tags hidden from the board's clips (its own label).
  hide: string[];
}

const byTag = new Map<string, number[]>();
docs.forEach((d, i) => d.tags.forEach((t) => (byTag.get(t) ?? byTag.set(t, []).get(t)!).push(i)));
const COLOURS = /^visual:(blue|red|green|white|black|yellow|pink|orange|purple|grey|gray|brown|teal|beige|cream|navy|gold|silver)$/;
// Specific looks and techniques: on many projects, neither rare nor everywhere.
const themes = shuffle(
  [...byTag.keys()].filter((t) => {
    const n = byTag.get(t)!.length;
    const g = t.split(':')[0];
    return (g === 'visual' || g === 'technique') && n >= 150 && n <= 1500 && !COLOURS.test(t) && new Set(byTag.get(t)!.map((i) => pageOf[i])).size >= 60;
  }),
);
const boards: Board[] = [];
for (const t of themes.slice(0, BOARDS)) {
  const clips = pick(byTag.get(t)!, 12);
  if (clips) boards.push({ kind: 'theme', name: t, clips, label: (i) => (tagSet[i].has(t) ? 1 : 0), hide: [t] });
}
const overlap = (a: string, b: string) => {
  const A = new Set(byTag.get(a));
  const both = byTag.get(b)!.filter((i) => A.has(i)).length;
  return both / (A.size + byTag.get(b)!.length - both);
};
const used = new Set(boards.map((b) => b.name));
const rest = themes.filter((t) => !used.has(t));
for (let i = 0, made = 0; i < rest.length && made < Math.ceil(BOARDS * 0.6); i++)
  for (let j = i + 1; j < rest.length && made < Math.ceil(BOARDS * 0.6); j++) {
    const [a, b] = [rest[i], rest[j]];
    if (used.has(a) || used.has(b) || overlap(a, b) > 0.02) continue;
    const ca = pick(byTag.get(a)!.filter((x) => !tagSet[x].has(b)), 6);
    const cb = pick(byTag.get(b)!.filter((x) => !tagSet[x].has(a)), 6);
    if (!ca || !cb || ca.some((x) => cb.some((y) => pageOf[x] === pageOf[y]))) continue;
    boards.push({
      kind: 'mix',
      name: `${a} + ${b}`,
      clips: [...ca, ...cb],
      frames: [...ca.map(() => 'a'), ...cb.map(() => 'b')],
      label: (k) => (tagSet[k].has(a) ? 1 : tagSet[k].has(b) ? 2 : 0),
      hide: [a, b],
    });
    used.add(a).add(b);
    made++;
  }
const byStudio = new Map<string, number[]>();
docs.forEach((_, i) => studiosOf[i].forEach((s) => (byStudio.get(s) ?? byStudio.set(s, []).get(s)!).push(i)));
for (const [s, xs] of shuffle([...byStudio])
  .filter(([, xs]) => new Set(xs.map((i) => pageOf[i])).size >= 20)
  .slice(0, Math.ceil(BOARDS * 0.6))) {
  const clips = pick(xs, 12);
  if (clips) boards.push({ kind: 'studio', name: s, clips, label: (i) => (studiosOf[i].includes(s) ? 1 : 0), hide: [] });
}

// ---- methods ------------------------------------------------------------------------

// The board's clips, with its labels' tags hidden from them for the run.
function withHidden<T>(b: Board, run: () => T): T {
  const saved = b.clips.map((c) => docs[c].tags);
  b.clips.forEach((c) => (docs[c].tags = docs[c].tags.filter((t) => !b.hide.includes(t))));
  // The engine reads pool docs' tags when it builds the pool.
  index.setPool([]);
  index.setPool(docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: d.added })));
  try {
    return run();
  } finally {
    b.clips.forEach((c, k) => (docs[c].tags = saved[k]));
  }
}

const engine = (b: Board, frames: boolean): number[] => {
  const board: BoardItem[] = b.clips.map((c, k) => ({ id: docs[c].id, frame: frames ? (b.frames?.[k] ?? null) : null }));
  return index.search({ ...emptyQuery(), board: 'eval', fuzziness: 1 }, { board }).ids.map((id) => rowOf.get(id)!);
};

// Cosine to the mean, with the engine's spread over pages.
function meanVector(b: Board): number[] {
  const { scales, data } = packed;
  const c = new Float32Array(D);
  for (const r of b.clips) for (let k = 0; k < D; k++) c[k] += data[r * D + k] * scales[r];
  const s = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    let x = 0;
    for (let k = 0; k < D; k++) x += c[k] * data[i * D + k];
    s[i] = x * scales[i];
  }
  const on = new Set(b.clips);
  const top = Array.from({ length: N }, (_, i) => i)
    .filter((i) => !on.has(i))
    .sort((x, y) => s[y] - s[x])
    .slice(0, 3000);
  let mu = 0;
  let sd = 0;
  for (const x of s) mu += x / N;
  for (const x of s) sd += (x - mu) ** 2 / N;
  sd = Math.sqrt(sd) || 1;
  const seen = new Map<number, number>();
  const eff = top.map((i) => {
    const r = seen.get(pageOf[i]) ?? 0;
    seen.set(pageOf[i], r + 1);
    return (0.8 * (s[i] - mu)) / sd - 0.3 * r;
  });
  return top.map((_, k) => k).sort((x, y) => eff[y] - eff[x]).map((k) => top[k]);
}

// ---- scoring -----------------------------------------------------------------------

function measure(ranked: number[], b: Board): Record<string, number> {
  const pages = new Set(b.clips.map((c) => pageOf[c]));
  const r = ranked.filter((i) => !pages.has(pageOf[i]));
  const top = r.slice(0, 50);
  const hits = top.filter((i) => b.label(i));
  let total = 0;
  for (let i = 0; i < N; i++) if (b.label(i) && !pages.has(pageOf[i])) total++;
  const out: Record<string, number> = { p50: hits.length / 50, r500: r.slice(0, 500).filter((i) => b.label(i)).length / Math.max(1, total) };
  if (b.kind === 'mix') {
    const a = hits.filter((i) => b.label(i) === 1).length;
    const c = hits.length - a;
    out.balance = Math.min(a, c) / Math.max(1, a, c);
  }
  return out;
}

const methods: [string, (b: Board) => number[]][] = [
  ['mean', meanVector],
  [
    'centred',
    (b) => {
      index.setWhitening(null);
      return engine(b, false);
    },
  ],
  [
    'engine',
    (b) => {
      index.setWhitening(whitening);
      return engine(b, false);
    },
  ],
];
if (withFrames)
  methods.push([
    'engine, framed',
    (b) => {
      index.setWhitening(whitening);
      return engine(b, b.kind === 'mix');
    },
  ]);

const results = new Map<string, Map<string, number[]>>();
const t0 = performance.now();
for (const b of boards)
  withHidden(b, () => {
    for (const [name, run] of methods) {
      const res = results.get(name) ?? results.set(name, new Map()).get(name)!;
      for (const [k, v] of Object.entries(measure(run(b), b))) (res.get(`${b.kind} ${k}`) ?? res.set(`${b.kind} ${k}`, []).get(`${b.kind} ${k}`)!).push(v);
    }
  });

const count = (k: Board['kind']) => boards.filter((b) => b.kind === k).length;
console.log(
  `${N} clips; ${count('theme')} theme, ${count('mix')} mix and ${count('studio')} studio boards (seed ${SEED}); tags ${BOARD_FIT.tags}, strand ${BOARD_FIT.strand}, ridge ${ridge}; ${((performance.now() - t0) / 1000).toFixed(1)} s`,
);
const cols = ['theme p50', 'theme r500', 'mix p50', 'mix balance', 'studio p50', 'studio r500'];
console.log(['method'.padEnd(16), ...cols.map((c) => c.padStart(12))].join(''));
for (const [name, res] of results) {
  const avg = (xs?: number[]) => (xs?.length ? (xs.reduce((a, x) => a + x, 0) / xs.length).toFixed(3) : '-');
  console.log([name.padEnd(16), ...cols.map((c) => avg(res.get(c)).padStart(12))].join(''));
}
