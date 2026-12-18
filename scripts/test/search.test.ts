// Checks for the search engine and taxonomy: run with `npm test`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { packVectors, type SearchBundle, type SearchDoc, unpackVectors } from '../../src/search/bundle.ts';
import { boardStrands, emptyQuery, parseText, type PoolItem, type SearchQuery, SearchIndex } from '../../src/search/engine.ts';
import { buildWhitening, packWhitening, unpackWhitening, whitened } from '../../src/search/whiten.ts';
import { classify, colorsOf, PROJECT_TYPES, SECTORS, splitStudios, yearOf } from '../../src/search/taxonomy.ts';

const DIMS = 8;
// A unit vector along `axis`, nudged toward `toward`.
const vec = (axis: number, toward = axis, mix = 0) => {
  const v = new Float32Array(DIMS);
  v[axis] = 1 - mix;
  v[toward] += mix;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

const doc = (id: string, title: string, page: number, caption: string, tags: string[]): SearchDoc => ({ id, title, page, caption, tags, duration: 8, width: 1920, height: 1080, added: 0 });

function library() {
  const bundle: SearchBundle = {
    version: 1,
    built: '',
    sites: { 'koto.com': 'Koto', 'pentagram.com': 'Pentagram' },
    pages: [
      { url: 'a', title: 'Nike Air', client: 'Nike', studios: ['Koto'], year: 2024, tags: ['Brand identity', 'Sport'], projectTypes: ['Brand identity'], sectors: ['Sport'], site: 'koto.com' },
      { url: 'b', title: 'Bike Share', client: 'Citi', studios: ['Pentagram'], year: 2021, tags: ['Signage & Environmental Graphics'], projectTypes: ['Environmental & signage'], sectors: [], site: 'pentagram.com' },
    ],
    docs: [
      doc('a1', 'Swoosh reveal', 0, 'A chrome swoosh logo spins over black', ['technique:3d-render', 'use:logo-reveal', 'visual:chrome', 'visual:black']),
      doc('a2', 'Kinetic type', 0, 'Bold kinetic type slams in with hard cuts', ['technique:kinetic-type', 'pacing:hard-cuts', 'visual:red']),
      doc('b1', 'Wayfinding', 1, 'Bike lane signs and pictograms animate on a blue field', ['technique:shape-layer', 'visual:blue']),
      doc('b2', 'Map loop', 1, 'A city map loops with moving dots', ['technique:shape-layer', 'use:loop', 'visual:blue-to-pink-gradient']),
      doc('c1', 'Liquid metal', -1, 'Liquid metal blobs merge and split', ['technique:fluid-sim', 'visual:silver']),
    ],
  };
  // a1 and c1 look alike (axis 0); a2 on its own; b1 and b2 alike (axis 2).
  const vectors = [vec(0), vec(1), vec(2), vec(2, 3, 0.2), vec(0, 4, 0.15)];
  // Filler, so visual scores have a crowd to stand out from.
  for (let i = 0; i < 40; i++) {
    bundle.docs.push(doc(`f${i}`, `Filler ${i}`, -1, 'Grey noise', []));
    vectors.push(vec(5 + (i % 3), 5 + ((i + 1) % 3), 0.3));
  }
  const packed = packVectors(vectors, DIMS);
  const index = new SearchIndex(bundle, unpackVectors(packed.buffer, bundle.docs.length, DIMS));
  const pool: PoolItem[] = bundle.docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: 0 }));
  index.setPool(pool);
  return { bundle, index, pool, vectors };
}

const q = (patch: Partial<SearchQuery>): SearchQuery => ({ ...emptyQuery(), ...patch });

test('parses facets, phrases and negations out of the text', () => {
  const p = parseText('client:nike "kinetic type" -loop studio:"Studio Dumbar" chrome');
  assert.deepEqual(p.facets, [
    { facet: 'client', raw: 'nike', neg: false },
    { facet: 'studio', raw: 'Studio Dumbar', neg: false },
  ]);
  assert.deepEqual(p.phrases, [['kinetic', 'type']]);
  assert.deepEqual(p.negs, [{ terms: ['loop'], phrases: [] }]);
  assert.equal(p.plain, 'kinetic type chrome');
});

test('parses operators between terms', () => {
  const p = parseText('nike OR adidas + chrome +metal -studio:koto');
  assert.deepEqual(
    p.units.map((u) => [u.terms.join(' '), u.op]),
    [
      ['nike', 'near'],
      ['adida', 'or'],
      ['chrom', 'and'],
      ['metal', 'and'],
    ],
  );
  assert.deepEqual(p.facets, [{ facet: 'studio', raw: 'koto', neg: true }]);
  assert.equal(p.plain, 'nike adidas chrome metal');
});

test('an empty query returns the pool in shuffle order, and a reshuffle reorders', () => {
  const { index, pool } = library();
  assert.deepEqual(index.search(q({ sort: 'shuffle' })).ids, pool.map((p) => p.id));
  index.setPool([...pool].reverse());
  assert.deepEqual(index.search(q({ sort: 'shuffle' })).ids, pool.map((p) => p.id).reverse());
});

test('exact needs every word; looser modes need fewer', () => {
  const { index } = library();
  const exact = index.search(q({ text: 'chrome blobs ', fuzziness: 0 }), { queryVector: null });
  assert.deepEqual(exact.ids, []);
  const loose = index.search(q({ text: 'chrome blobs ', fuzziness: 0.8 }), { queryVector: null });
  assert.deepEqual(new Set(loose.ids), new Set(['a1', 'c1']));
});

test('typos match only words the library does not know', () => {
  const { index } = library();
  // "nike" is a real word here: it must not pull in "bike".
  assert.deepEqual(index.search(q({ text: 'nike ', fuzziness: 0.5 }), { queryVector: null }).ids.sort(), ['a1', 'a2']);
  assert.deepEqual(index.search(q({ text: 'chrme ', fuzziness: 0 }), { queryVector: null }).ids, []);
  assert.deepEqual(index.search(q({ text: 'chrme ', fuzziness: 0.5 }), { queryVector: null }).ids, ['a1']);
});

test('the word being typed matches as a prefix', () => {
  const { index } = library();
  assert.deepEqual(index.search(q({ text: 'pictog', fuzziness: 0 }), { queryVector: null }).ids, ['b1']);
});

test('facets are OR within, AND across, and counts ignore their own selection', () => {
  const { index } = library();
  const r = index.search(q({ filters: { technique: ['shape-layer', 'fluid-sim'], studio: ['Pentagram'] } }));
  assert.deepEqual(r.ids.sort(), ['b1', 'b2']);
  const technique = Object.fromEntries(r.facets.technique ?? []);
  // Within Pentagram: two shape-layer clips; fluid-sim is selected but has none there.
  assert.equal(technique['shape-layer'], 2);
  assert.equal(technique['fluid-sim'], 0);
  const studio = Object.fromEntries(r.facets.studio ?? []);
  // Studio counts follow the technique filter, not the studio one.
  assert.equal(studio.Pentagram, 2);
  assert.equal(studio.Koto, undefined);
});

test('filter values match regardless of case', () => {
  const { index } = library();
  assert.deepEqual(index.search(q({ filters: { studio: ['pentagram'] } })).ids.sort(), ['b1', 'b2']);
});

test('field syntax in the text filters', () => {
  const { index } = library();
  const r = index.search(q({ text: 'client:nike' }));
  assert.deepEqual(r.ids.sort(), ['a1', 'a2']);
  assert.deepEqual(r.parsed, [{ facet: 'client', raw: 'nike', value: 'Nike', neg: false }]);
});

test('colour and format facets come from tags and size', () => {
  const { index } = library();
  assert.deepEqual(index.search(q({ filters: { color: ['pink'] } })).ids, ['b2']);
  assert.equal(index.search(q({ filters: { aspect: ['landscape'] } })).ids.length, 45);
});

test('looks bring in clips with no matching words only when fuzzy enough', () => {
  const { index, vectors } = library();
  // A text vector that sits right on c1 (liquid metal), which shares no words with "swoosh".
  const qv = vectors[4];
  const strict = index.search(q({ text: 'swoosh ', fuzziness: 0.2 }), { queryVector: qv });
  assert.deepEqual(strict.ids, ['a1']);
  const fuzzy = index.search(q({ text: 'swoosh ', fuzziness: 1 }), { queryVector: qv });
  assert.ok(fuzzy.ids.includes('c1'), `got ${fuzzy.ids}`);
  assert.equal(fuzzy.ids[0], 'a1', 'the text match still ranks first');
  assert.equal(fuzzy.textMatches, 1);
  assert.equal(fuzzy.semantic, 'on');
  assert.equal(index.search(q({ text: 'swoosh ' }), { queryVector: undefined }).semantic, 'pending');
});

test('similar ranks by look and keeps the seed first', () => {
  const { index } = library();
  const r = index.search(q({ similar: ['b1'], fuzziness: 1 }));
  assert.equal(r.ids[0], 'b1');
  assert.equal(r.ids[1], 'b2');
  assert.ok(!r.ids.includes('a2'));
});

test('exclusions and negations drop clips', () => {
  const { index } = library();
  assert.ok(!index.search(q({}), { exclude: new Set(['a1']) }).ids.includes('a1'));
  assert.deepEqual(index.search(q({ text: 'shape -loop ', fuzziness: 0 }), { queryVector: null }).ids, ['b1']);
});

test('or accepts either side, + requires both at any fuzziness', () => {
  const { index } = library();
  const ids = (patch: Partial<SearchQuery>) => index.search(q(patch), { queryVector: null }).ids.sort();
  // Side by side at Exact: both words. With or: either.
  assert.deepEqual(ids({ text: 'swoosh map ', fuzziness: 0 }), []);
  assert.deepEqual(ids({ text: 'swoosh or map ', fuzziness: 0 }), ['a1', 'b2']);
  // Loose, side by side: one of two is enough; + requires both.
  assert.deepEqual(ids({ text: 'chrome blobs ', fuzziness: 1 }), ['a1', 'c1']);
  assert.deepEqual(ids({ text: 'chrome + blobs ', fuzziness: 1 }), []);
  assert.deepEqual(ids({ text: 'chrome or blobs + spins ', fuzziness: 1 }), ['a1']);
});

test('spellings, word forms and compounds meet', () => {
  const { index } = library();
  const ids = (text: string) => index.search(q({ text, fuzziness: 0 }), { queryVector: null }).ids.sort();
  // The filler captions say "Grey"; American spellings fold into British.
  assert.deepEqual(ids('gray '), ids('grey '));
  assert.ok(ids('grey ').length > 0);
  // "loops" in a caption, "looping" typed.
  assert.deepEqual(ids('looping '), ids('loop '));
  assert.deepEqual(ids('animating '), ids('animate '));
  // Half a suffix typed still finds the stem.
  assert.deepEqual(ids('pictogr'), ['b1']);
  // "hardcuts" is the tag's two words, in order.
  assert.deepEqual(ids('hardcuts '), ['a2']);
});

test('pills search like typed terms, with their operators', () => {
  const { index } = library();
  const ids = (patch: Partial<SearchQuery>) => index.search(q(patch), { queryVector: null }).ids.sort();
  assert.deepEqual(ids({ pills: [{ text: 'swoosh', op: 'near' }, { text: 'map', op: 'or' }], fuzziness: 0 }), ['a1', 'b2']);
  // A pending operator applies to what's being typed.
  assert.deepEqual(ids({ pills: [{ text: 'swoosh', op: 'near' }], nextOp: 'or', text: 'map', fuzziness: 0 }), ['a1', 'b2']);
  // A pill of several words matches them together.
  assert.deepEqual(ids({ pills: [{ text: 'kinetic type', op: 'near' }], fuzziness: 0 }), ['a2']);
  assert.deepEqual(ids({ pills: [{ text: 'loop', op: 'near', neg: true }], text: 'shape ', fuzziness: 0 }), ['b1']);
});

test('exclusions work on their own and on facets', () => {
  const { index } = library();
  const n = index.search(q({})).ids.length;
  // -loop alone drops the loop clip and keeps the rest.
  const r = index.search(q({ text: '-loop ' }), { queryVector: null });
  assert.equal(r.ids.length, n - 1);
  assert.ok(!r.ids.includes('b2'));
  // -studio:koto leaves Koto out instead of filtering to it.
  const notKoto = index.search(q({ text: '-studio:koto' }));
  assert.ok(!notKoto.ids.includes('a1') && !notKoto.ids.includes('a2'));
  assert.equal(notKoto.ids.length, n - 2);
  assert.deepEqual(notKoto.parsed, [{ facet: 'studio', raw: 'koto', value: 'Koto', neg: true }]);
  assert.equal(index.search(q({ notFilters: { studio: ['Koto'] } })).ids.length, n - 2);
  // A negated phrase drops only clips with the words in order.
  const kept = index.search(q({ text: 'type -"hard cuts" ', fuzziness: 0 }), { queryVector: null }).ids;
  assert.ok(!kept.includes('a2'));
  const both = index.search(q({ text: 'bold -"cuts hard" ', fuzziness: 0 }), { queryVector: null }).ids;
  assert.ok(both.includes('a2'), 'words present out of order are not the phrase');
});

test('suggestions offer facet values for what is typed, counted within the filters', () => {
  const { index } = library();
  const s = index.search(q({ text: 'pent' })).suggestions;
  assert.equal(s[0]?.facet, 'studio');
  assert.equal(s[0]?.value, 'Pentagram');
  assert.equal(s[0]?.count, 2);
  // Within Koto's work there is no Pentagram to offer.
  assert.equal(index.search(q({ text: 'pent', filters: { studio: ['Koto'] } })).suggestions.length, 0);
});

test('taxonomy maps scraped tags and fields onto fixed lists', () => {
  assert.deepEqual(classify(['Brand Identity', 'Motion Graphics & Film', 'New York', 'Challenge'], PROJECT_TYPES), ['Brand identity', 'Motion & film']);
  assert.deepEqual(classify(['Fintech', 'NBA'], SECTORS), ['Finance', 'Sport']);
  assert.deepEqual(colorsOf(['visual:neon-green', 'visual:blue-to-pink-gradient', 'visual:typography']).sort(), ['blue', 'gradient', 'green', 'neon', 'pink']);
  assert.equal(yearOf('2023–Present'), 2023);
  assert.equal(yearOf('25-26'), 2025);
  assert.equal(yearOf('soon'), null);
  assert.deepEqual(splitStudios('Studio Dumbar/DEPT®'), ['Studio Dumbar', 'DEPT®']);
  assert.deepEqual(splitStudios('FutureDeluxe, Patswerk'), ['FutureDeluxe', 'Patswerk']);
});

test('int8 vectors keep their ranking', () => {
  const vs = Array.from({ length: 50 }, (_, i) => Float32Array.from({ length: 32 }, (_, k) => Math.sin(i * 7 + k * 3)).map((x, _k, a) => x / Math.hypot(...a)));
  const packed = unpackVectors(packVectors(vs, 32).buffer, 50, 32);
  const target = vs[3];
  const exact = vs.map((v, i) => [i, v.reduce((s, x, k) => s + x * target[k], 0)]).sort((a, b) => b[1] - a[1]);
  const approx = vs.map((_, i) => [i, packed.scales[i] * Array.from(packed.data.subarray(i * 32, i * 32 + 32)).reduce((s, x, k) => s + x * target[k], 0)]).sort((a, b) => b[1] - a[1]);
  assert.deepEqual(approx.slice(0, 10).map((x) => x[0]), exact.slice(0, 10).map((x) => x[0]));
});

const items = (ids: string[], frame: string | null = null) => ids.map((id) => ({ id, frame }));

// Two strands of look (axes 0 and 2, each clip nudged a little its own
// way), six clips each, and filler elsewhere. `tags` gives the strands tags.
function strandLibrary(tags = false) {
  const dims = 16;
  const unit = (v: number[]) => {
    const n = Math.hypot(...v);
    return Float32Array.from(v, (x) => x / n);
  };
  const near = (axis: number, j: number) => unit(Array.from({ length: dims }, (_, k) => (k === axis ? 1 : k === 8 + (j % 8) ? 0.25 : 0)));
  const docs: SearchDoc[] = [];
  const vectors: Float32Array[] = [];
  for (let j = 0; j < 6; j++) {
    docs.push(doc(`m${j}`, `Metal ${j}`, -1, '', tags ? ['technique:3d-render', 'visual:chrome'] : []));
    vectors.push(near(0, j));
    docs.push(doc(`t${j}`, `Type ${j}`, -1, '', tags ? ['technique:kinetic-type', 'visual:black'] : []));
    vectors.push(near(2, j));
  }
  for (let i = 0; i < 60; i++) {
    docs.push(doc(`f${i}`, `Filler ${i}`, -1, '', tags ? [`visual:filler-${i % 5}`] : []));
    vectors.push(unit(Array.from({ length: dims }, (_, k) => (k === 4 + (i % 3) ? 1 : k === 5 + ((i + 1) % 3) ? 0.4 : 0))));
  }
  const bundle: SearchBundle = { version: 1, built: '', sites: {}, pages: [], docs };
  const packed = unpackVectors(packVectors(vectors, dims).buffer, docs.length, dims);
  const index = new SearchIndex(bundle, packed);
  index.setPool(docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: 0 })));
  return { index, packed, vectors, docs };
}

test('a board ranks what would fit it, leaving out what is already on it', () => {
  const { index } = library();
  const r = index.search(q({ board: 'board-1', fuzziness: 0.75 }), { board: items(['a1', 'b1']) });
  assert.ok(!r.ids.includes('a1') && !r.ids.includes('b1'), `got ${r.ids}`);
  assert.ok(r.ids.includes('c1') && r.ids.includes('b2'), `got ${r.ids}`);
  assert.ok(!r.ids.some((id) => id.startsWith('f')), `filler got in: ${r.ids}`);
  assert.deepEqual(r.board, { clips: 2, compared: 2, tagged: 2, strands: 0, whitened: false });
  assert.equal(r.textMatches, 0);
});

test('a board without its clips, or with nothing to compare, finds nothing', () => {
  const { index } = library();
  // No clips sent: the board is ignored.
  assert.equal(index.search(q({ board: 'board-1' })).ids.length, index.size);
  const empty = index.search(q({ board: 'board-1' }), { board: [] });
  assert.deepEqual(empty.ids, []);
  assert.deepEqual(empty.board, { clips: 0, compared: 0, tagged: 0, strands: 0, whitened: false });
  // A clip the index knows nothing about.
  assert.deepEqual(index.search(q({ board: 'board-1' }), { board: items(['upload-1']) }).board, { clips: 1, compared: 0, tagged: 0, strands: 0, whitened: false });
});

test('a board of two looks finds more of each, taking turns', () => {
  const { index } = strandLibrary();
  const board = items(['m0', 'm1', 'm2', 'm3', 't0', 't1', 't2', 't3']);
  const r = index.search(q({ board: 'b', fuzziness: 0.5 }), { board });
  assert.equal(r.board?.strands, 2);
  assert.deepEqual([...r.ids].sort(), ['m4', 'm5', 't4', 't5']);
  // One of each first, not both of the stronger strand.
  assert.notEqual(r.ids[0][0], r.ids[1][0], `got ${r.ids}`);
});

test('a board that is much of a small library still finds what comes close', () => {
  // Ten clips of one look on the board, two more that come near it, and a
  // crowd of 20 elsewhere: the board's own clips mustn't set the bar.
  const dims = 16;
  const unit = (v: number[]) => {
    const n = Math.hypot(...v);
    return Float32Array.from(v, (x) => x / n);
  };
  const docs: SearchDoc[] = [];
  const vectors: Float32Array[] = [];
  for (let j = 0; j < 10; j++) {
    docs.push(doc(`b${j}`, `Board ${j}`, -1, '', []));
    vectors.push(unit(Array.from({ length: dims }, (_, k) => (k === 0 ? 1 : k === 8 + (j % 8) ? 0.25 : 0))));
  }
  for (let j = 0; j < 2; j++) {
    docs.push(doc(`c${j}`, `Close ${j}`, -1, '', []));
    vectors.push(unit(Array.from({ length: dims }, (_, k) => (k === 0 ? 1 : k === 3 + j ? 0.9 : 0))));
  }
  for (let i = 0; i < 20; i++) {
    docs.push(doc(`f${i}`, `Filler ${i}`, -1, '', []));
    vectors.push(unit(Array.from({ length: dims }, (_, k) => (k === 5 + (i % 3) ? 1 : k === 6 + ((i + 1) % 3) ? 0.4 : 0))));
  }
  const index = new SearchIndex({ version: 1, built: '', sites: {}, pages: [], docs }, unpackVectors(packVectors(vectors, dims).buffer, docs.length, dims));
  index.setPool(docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: 0 })));
  const r = index.search(q({ board: 'b', fuzziness: 0.5 }), { board: items(docs.slice(0, 10).map((d) => d.id)) });
  assert.deepEqual([...r.ids].sort(), ['c0', 'c1']);
});

test("a board's frames are its strands", () => {
  const { index } = strandLibrary();
  // Two frames, and two loose clips that join the frame they look like.
  const board = [...items(['m0', 'm1', 'm2'], 'frame-metal'), ...items(['t0', 't1', 't2'], 'frame-type'), ...items(['m3', 't3'])];
  const r = index.search(q({ board: 'b', fuzziness: 0.5 }), { board });
  assert.equal(r.board?.strands, 2);
  assert.deepEqual([...r.ids].sort(), ['m4', 'm5', 't4', 't5']);
  assert.notEqual(r.ids[0][0], r.ids[1][0], `got ${r.ids}`);
  // A frame of one clip isn't a strand: with no others, k-means decides.
  const single = index.search(q({ board: 'b' }), { board: [...items(['m0'], 'lonely'), ...items(['m1', 't0'])] });
  assert.equal(single.board?.strands, 0);
});

test('strands come from frames first, then loose clips by look', () => {
  const unit = (axis: number, j: number) => Float32Array.from({ length: 8 }, (_, k) => (k === axis ? 1 : k === 4 + (j % 4) ? 0.2 : 0)).map((x, _k, a) => x / Math.hypot(...a));
  const vs = [unit(0, 0), unit(0, 1), unit(1, 0), unit(1, 1), unit(1, 2), unit(1, 3), unit(2, 0)];
  const frames = ['f', 'f', null, null, null, null, null];
  const strands = boardStrands(vs, frames);
  assert.deepEqual(strands[0].members, [0, 1]);
  // Five loose clips make strands of their own; the odd one out joins one.
  assert.equal(strands.flatMap((s) => s.members).length, vs.length);
  assert.ok(strands.length >= 2);
  assert.deepEqual(boardStrands(vs.slice(0, 3), ['f', 'f', null]).map((s) => s.members), [[0, 1, 2]]);
});

test('whitening survives packing, and a board measured through it still fits', () => {
  const { index, packed } = strandLibrary();
  const w = buildWhitening(packed);
  const back = unpackWhitening(packWhitening(w).buffer, w.dims);
  assert.equal(back.ridge, 3);
  assert.ok(Math.max(...back.inverse.map((x, i) => Math.abs(x - w.inverse[i]))) < 1e-6);
  // P is symmetric, and (Σ + λI) P = I.
  assert.ok(Math.abs(back.inverse[1 * w.dims + 2] - back.inverse[2 * w.dims + 1]) < 1e-6);
  const D = w.dims;
  const x = Float32Array.from({ length: D }, (_, k) => Math.sin(k + 1));
  const px = whitened(w, Float32Array.from(x, (v, k) => v + w.mean[k]));
  assert.equal(px.length, D);
  index.setWhitening(back);
  const r = index.search(q({ board: 'b', fuzziness: 0.5 }), { board: items(['m0', 'm1', 'm2', 'm3', 't0', 't1', 't2', 't3']) });
  assert.equal(r.board?.whitened, true);
  assert.deepEqual([...r.ids].sort(), ['m4', 'm5', 't4', 't5']);
});

test('without vectors, a board goes by the tags its clips share', () => {
  const { docs } = strandLibrary(true);
  // The same library, text only: no vectors at all.
  const bundle: SearchBundle = { version: 1, built: '', sites: {}, pages: [], docs };
  const index = new SearchIndex(bundle, null);
  index.setPool(docs.map((d) => ({ id: d.id, name: d.title, width: d.width, height: d.height, duration: d.duration, added: 0 })));
  const r = index.search(q({ board: 'b', fuzziness: 0.5 }), { board: items(['m0', 'm1', 'm2']) });
  assert.deepEqual(r.board, { clips: 3, compared: 0, tagged: 3, strands: 0, whitened: false });
  assert.deepEqual([...r.ids].sort(), ['m3', 'm4', 'm5']);
});

test('a board narrows text, and text narrows a board', () => {
  const { index } = library();
  const r = index.search(q({ text: 'blue ', board: 'board-1', fuzziness: 0.75 }), { board: items(['b1']), queryVector: null });
  assert.deepEqual(r.ids, ['b2']);
});
