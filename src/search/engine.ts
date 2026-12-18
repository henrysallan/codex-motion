// The search engine: text, facets and visual similarity over the Feed's
// pool of clips, all in memory. Runs in a worker (search.worker.ts) and in
// tests; it has no DOM or fetch.
//
// A query is text pills (committed terms), the free text still being typed,
// facet filters, "similar to" seeds and a fuzziness from 0 (exact) to 1
// (loose):
//
// - Facets are hard constraints: OR within a facet, AND across facets. A
//   facet can also exclude (`-studio:koto`, notFilters).
// - Text is BM25F over weighted fields (title, studio/client, tags, project
//   type and sector, caption, description). Each query word also matches its
//   prefixes and, as fuzziness rises, its typos.
// - Terms (each pill, each free word or quoted phrase) join three ways:
//   side by side, fuzziness decides how many must match (Exact: all);
//   `or` joins its neighbours into one clause that any of them satisfies;
//   `+` (or `and`) makes the clauses on both sides required at any
//   fuzziness. `or` binds tighter: `nike or adidas + chrome` is
//   (nike or adidas) and chrome. `-word`, `-"a phrase"` and negated pills
//   drop the clips that match them.
// - Visual similarity scores each clip's SigLIP image vector against the
//   query's text vector (embedded elsewhere, same model), and against the
//   centroid of the best text matches ("more like these"). Scores are
//   standardised per query, because raw text-to-image cosines sit in a narrow
//   band; fuzziness lowers the z-score a clip needs to get in on looks alone.
// - A board (one of the user's collections) ranks the pool by how well each
//   clip would fit on it, and leaves out what's already there. The board's
//   clips fall into strands: its frames, else a spherical k-means over their
//   vectors. A clip scores by the strand it fits best plus the board as a
//   whole, each by look (the strand's direction from the library, whitened:
//   src/search/whiten.ts) and by the tags the strand's clips have in common,
//   and the order takes turns between strands. See BOARD_FIT.
//
// Text matches rank first by default; strong visual matches interleave.

import type { PackedVectors, SearchBundle, SearchDoc, SearchPage } from './bundle.ts';
import { type Whitening, whitened } from './whiten.ts';
import { aspectOf, colorsOf, durationOf, FACETS, type FacetKey, facetByAlias, fixedOrder, valueLabel } from './taxonomy.ts';

const FACET_KEYS = FACETS.map((f) => f.key);
const NF = FACET_KEYS.length;

export type SortMode = 'relevance' | 'shuffle' | 'newest';

// How a term joins the one before it: 'near' leaves it to fuzziness, 'and'
// requires both sides, 'or' accepts either.
export type TermOp = 'near' | 'and' | 'or';

// A committed term: one or more words (or a quoted phrase) that match as a
// unit. `neg` excludes what it matches instead.
export interface TextPill {
  text: string;
  op: TermOp;
  neg?: boolean;
}

export interface SearchQuery {
  // What's still being typed; it searches as it's typed, after the pills.
  text: string;
  pills: TextPill[];
  // An operator typed on its own, waiting for the next term.
  nextOp: 'and' | 'or' | null;
  filters: Partial<Record<FacetKey, string[]>>;
  // Values whose clips are left out.
  notFilters: Partial<Record<FacetKey, string[]>>;
  // Asset ids: rank by looking like these.
  similar: string[];
  // A collection id: rank by fitting that board. Its clips come with the
  // search (opts.board), since the index doesn't know the boards.
  board: string | null;
  fuzziness: number;
  sort: SortMode;
}

export const emptyQuery = (): SearchQuery => ({ text: '', pills: [], nextOp: null, filters: {}, notFilters: {}, similar: [], board: null, fuzziness: 0.5, sort: 'relevance' });

// A patch that clears the search but keeps fuzziness and sort.
export const cleared = (): Partial<SearchQuery> => ({ text: '', pills: [], nextOp: null, filters: {}, notFilters: {}, similar: [], board: null });

// Does the query have words to rank by (pills or typed text)?
export const hasText = (q: Pick<SearchQuery, 'text' | 'pills'>) => !!q.text.trim() || (q.pills ?? []).some((p) => !p.neg);

// The query's positive words, pills then typed text, as one string.
export const searchText = (q: Pick<SearchQuery, 'text' | 'pills'>) =>
  [...(q.pills ?? []).filter((p) => !p.neg).map((p) => p.text), q.text].join(' ');

// A clip in the Feed, in its shuffled order. Clips missing from the bundle
// (a stale index) are searchable by name and format, and by `extra` when
// the app built their doc itself (uploads shared to the Feed).
export interface PoolItem {
  id: string;
  name: string;
  width: number;
  height: number;
  duration: number;
  added: number;
  extra?: PoolDoc;
}

// A doc built in the app with src/search/docs.ts; `doc.page` is ignored in
// favour of `page`. `rev` changes whenever the doc does, so a pool with the
// same clips still rebuilds.
export interface PoolDoc {
  rev: string;
  doc: SearchDoc;
  page: SearchPage | null;
  siteName: string;
}

export interface Suggestion {
  facet: FacetKey;
  value: string;
  label: string;
  count: number;
  // What of the typed text the suggestion stands for.
  replace: 'all' | 'last';
}

// A clip's metadata in brief, for the Feed's database view.
export interface ClipInfo {
  // The project's title, else the clip's.
  title: string;
  studios: string[];
  client?: string;
  year?: number;
  // The site's display name.
  site?: string;
  projectTypes: string[];
  // Technique and content labels.
  tags: string[];
  caption?: string;
}

export type SemanticState = 'off' | 'pending' | 'on';

export interface SearchResult {
  ids: string[];
  // Clips in the pool, after exclusions.
  total: number;
  // Of `ids`, how many matched the text itself (the rest came in on looks).
  textMatches: number;
  facets: Partial<Record<FacetKey, [string, number][]>>;
  suggestions: Suggestion[];
  semantic: SemanticState;
  // The `field:value` tokens in the typed text, in order, and the facet
  // value each resolved to (null: none). `neg` for `-field:value`.
  parsed: { facet: FacetKey; raw: string; value: string | null; neg: boolean }[];
  // The typed text this result answers, so the bar can tell a stale one.
  text: string;
  // With a board: how many clips it has, and how many of them can be
  // compared by look (0 until the vectors arrive, or if none have one), how
  // many by their tags, into how many strands, and whether by the
  // whitening (else from the library's mean).
  board: { clips: number; compared: number; tagged: number; strands: number; whitened: boolean } | null;
  ms: number;
}

// A clip on a board, and the frame it's in (null: loose on the board).
export interface BoardItem {
  id: string;
  frame: string | null;
}

// How a board scores the pool: per doc, its fit (a z-score; -9 for a doc it
// can't judge) and the strand it fits best, with each strand's share of the
// board.
interface BoardFit {
  key: string;
  fit: Float32Array;
  strand: Uint8Array;
  share: Float32Array;
}

// How a board's fit is put together, tuned offline with
// scripts/board-eval.ts (which changes these to try others). Over three
// seeds of 36 boards from the production index, as set here it finds 2.5x
// as many clips sharing a board's theme in its top 50 as the board's mean
// vector does.
export const BOARD_FIT = {
  // Of a strand's (and the whole board's) score, the share that comes from
  // shared tags rather than look. 0.15 finds a little more than none; 0.3
  // finds no more, and costs boards of two looks their balance (the rarer
  // look's share of the top 50 against the commoner's, 0.28 down to 0.20).
  tags: 0.15,
  // Of a clip's fit, the share from its best strand; the rest is the whole
  // board.
  strand: 0.7,
  // The board's most telling tags that count, by tf-idf.
  tagTerms: 24,
};

// ---- text ------------------------------------------------------------------------

const STOP = new Set(
  'a an the and or of to in on with for by at from as is are be its it into over then while that this these those his her their our your very'.split(' '),
);

export function normalize(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

// The tagger writes British English; queries come in both. American
// spellings fold into British before stemming, on both sides.
const SPELLING_ROOTS: [string, string][] = [
  ['color', 'colour'],
  ['gray', 'grey'],
  ['flavor', 'flavour'],
  ['honor', 'honour'],
  ['behavior', 'behaviour'],
  ['favorite', 'favourite'],
  ['neighbor', 'neighbour'],
  ['humor', 'humour'],
  ['armor', 'armour'],
  ['harbor', 'harbour'],
  ['jewelry', 'jewellery'],
  ['aluminum', 'aluminium'],
];
const SPELLING_WORDS: Record<string, string> = {
  center: 'centre',
  centers: 'centres',
  centered: 'centred',
  centering: 'centring',
  theater: 'theatre',
  theaters: 'theatres',
  fiber: 'fibre',
  fibers: 'fibres',
  catalog: 'catalogue',
  analog: 'analogue',
  dialog: 'dialogue',
};

export function canon(w: string): string {
  const whole = SPELLING_WORDS[w];
  if (whole) return whole;
  for (const [us, uk] of SPELLING_ROOTS) if (w.startsWith(us)) return uk + w.slice(us.length);
  // stylize -> stylise, visualization -> visualisation, analyze -> analyse.
  if (w.length > 5) return w.replace(/([^aeiou])iz(e|ed|es|er|ers|ing|ation|ations)$/, '$1is$2').replace(/yz(e|ed|es|ing)$/, 'ys$1');
  return w;
}

const hasVowel = (s: string) => /[aeiouy]/.test(s);
// "slamm" -> "slam", but "fall" and "press" stay.
const undouble = (s: string) => (/([b-df-hj-np-tv-z])\1$/.test(s) && !/(ll|ss|zz|ff)$/.test(s) ? s.slice(0, -1) : s);

// A light suffix stripper, the same at index and query time, so "animated",
// "animation", "animate" and "animating" meet, as do "loop", "loops" and
// "looping". Stems needn't be words.
export function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 6 && w.endsWith('ation')) return w.slice(0, -3);
  if (w.length > 5 && w.endsWith('ing')) {
    const s = w.slice(0, -3);
    if (s.length >= 3 && hasVowel(s)) return undouble(s);
  }
  if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) {
    const s = w.slice(0, -2);
    if (s.length >= 4 && hasVowel(s)) return undouble(s);
  }
  if (w.length >= 5 && w.endsWith('e') && !/(ee|ue|ie)$/.test(w)) return w.slice(0, -1);
  return w;
}

export function words(s: string): string[] {
  return normalize(s)
    .replace(/\b([23])[\s-]d\b/g, '$1d')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP.has(w));
}

const tokenCache = new Map<string, string>();
const token = (w: string) => {
  let t = tokenCache.get(w);
  if (t === undefined) {
    t = stem(canon(w));
    if (tokenCache.size < 200_000) tokenCache.set(w, t);
  }
  return t;
};

export const tokens = (s: string) => words(s).map(token);

// Fields and their weights; b is BM25's length normalisation.
const FIELDS = [
  { w: 3, b: 0.3 }, // title, page title
  { w: 3, b: 0.2 }, // client, studios
  { w: 2.5, b: 0.4 }, // vocabulary and visual tags
  { w: 2, b: 0.4 }, // project type, sector, site tags, site name
  { w: 1.5, b: 0.6 }, // caption
  { w: 0.6, b: 0.75 }, // page description
];
const K1 = 1.2;

// Levenshtein distance, giving up past `max`.
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// Words that join terms rather than search for anything.
const OPS: Record<string, 'and' | 'or'> = { '+': 'and', '&': 'and', '&&': 'and', and: 'and', or: 'or', '|': 'or', '||': 'or' };
export const opOf = (word: string): 'and' | 'or' | undefined => OPS[word.toLowerCase()];

// Words (and phrases, which must also appear in order) that match as one
// term, joined to the term before by `op`.
export interface Unit {
  terms: string[];
  phrases: string[][];
  op: TermOp;
}

// Words that exclude the clips containing all of them (and the phrases).
export interface Ban {
  terms: string[];
  phrases: string[][];
}

interface ParsedText {
  terms: string[];
  phrases: string[][];
  // One per word or quoted phrase.
  units: Unit[];
  negs: Ban[];
  facets: { facet: FacetKey; raw: string; neg: boolean }[];
  // The free text for embedding: no syntax, no negations.
  plain: string;
}

// "kinetic type" -studio:koto client:nike chrome or +metal
export function parseText(text: string): ParsedText {
  const out: ParsedText = { terms: [], phrases: [], units: [], negs: [], facets: [], plain: '' };
  const plain: string[] = [];
  const re = /(-?)(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;
  let op: TermOp = 'near';
  for (const m of text.matchAll(re)) {
    const [, neg, field] = m;
    const quoted = m[3];
    let bare = m[4];
    if (!neg && !field && bare !== undefined) {
      const o = opOf(bare);
      if (o) {
        op = o;
        continue;
      }
      // "+metal": required.
      if (bare.length > 1 && bare.startsWith('+')) {
        op = 'and';
        bare = bare.slice(1);
      }
    }
    const value = quoted ?? bare ?? '';
    const def = field ? facetByAlias(field) : undefined;
    if (def && value) {
      out.facets.push({ facet: def.key, raw: value, neg: !!neg });
      continue;
    }
    const raw = field && !def ? `${field} ${value}` : value;
    const ts = tokens(raw);
    if (!ts.length) continue;
    const phrase = quoted !== undefined && ts.length > 1;
    if (neg) {
      out.negs.push({ terms: ts, phrases: phrase ? [ts] : [] });
      continue;
    }
    out.terms.push(...ts);
    if (phrase) {
      out.phrases.push(ts);
      out.units.push({ terms: ts, phrases: [ts], op });
    } else ts.forEach((t, i) => out.units.push({ terms: [t], phrases: [], op: i ? 'near' : op }));
    op = 'near';
    plain.push(raw);
  }
  out.plain = plain.join(' ').trim();
  return out;
}

// Free text as the embedder should see it: lowercased, syntax removed.
export const embeddingText = (text: string) => normalize(parseText(text).plain).replace(/\s+/g, ' ').trim();

// ---- index -------------------------------------------------------------------------

// "technique:3d-render" -> "3D render"; "visual:liquid-metal" -> "liquid metal".
const tagTextCache = new Map<string, string>();
function tagText(tag: string): string {
  let t = tagTextCache.get(tag);
  if (t === undefined) {
    const [group, value = ''] = tag.split(':', 2);
    t = group === 'visual' ? value.replace(/-/g, ' ') : valueLabel(group as FacetKey, value);
    tagTextCache.set(tag, t);
  }
  return t;
}

// A page's tokens for the fields it fills: who, meta and description.
interface PageTokens {
  who: string[];
  meta: string[];
  description: string[];
}

const pageTokensOf = (p: SearchPage, siteName: string): PageTokens => ({
  who: tokens([p.client ?? '', ...p.studios].join(' . ')),
  meta: tokens([...p.projectTypes, ...p.sectors, ...p.tags, siteName, p.site].join(' . ')),
  description: tokens(p.description ?? ''),
});

const colorCache = new Map<string, string[]>();
const colorsOfTag = (tag: string) => {
  let c = colorCache.get(tag);
  if (!c) colorCache.set(tag, (c = colorsOf([tag])));
  return c;
};

interface Doc {
  id: string;
  // Row in the packed vectors, or -1.
  vrow: number;
  added: number;
  year: number;
  // The page it came from, for spreading results: the bundle's page
  // index, else a key of its own.
  page: number;
  // Normalised words of every field, for phrase checks.
  hay: string;
}

interface Posting {
  docs: Int32Array;
  // Saturated, field-weighted term frequency per doc.
  sat: Float32Array;
  idf: number;
}

// One facet's values, interned, and each doc's value ids (CSR).
interface FacetColumn {
  values: string[];
  ids: Map<string, number>;
  // Lowercased, for filters set from elsewhere ("studio dumbar").
  folded: Map<string, number>;
  start: Int32Array;
  vals: Int32Array;
  // Docs per value across the whole pool, for suggestions.
  pool: Int32Array;
}

export class SearchIndex {
  private readonly bundle: SearchBundle;
  private vectors: PackedVectors | null;
  private readonly bundleRow = new Map<string, number>();
  private docs: Doc[] = [];
  private docIndex = new Map<string, number>();
  // Display (shuffle) position of each doc.
  private pos = new Int32Array(0);
  private postings = new Map<string, Posting>();
  // Sorted, for prefix lookups and typo scans.
  private terms: string[] = [];
  private columns: FacetColumn[] = [];
  private pageCache = new Map<number, PageTokens>();
  // Pool docs built by the app, by id: their rev.
  private revs = new Map<string, string>();
  private semCache: { key: string; z: Float32Array } | null = null;
  private prfCache: { key: string; z: Float32Array } | null = null;
  private simCache: { key: string; z: Float32Array } | null = null;
  private boardCache: BoardFit | null = null;
  // The mean of every vector in the bundle.
  private centre: Float32Array | null = null;
  private whitening: Whitening | null = null;
  // Each pool doc's tags as ids (CSR), and how many docs carry each.
  private tagIds = new Map<string, number>();
  private tagStart = new Int32Array(1);
  private tagVals = new Int32Array(0);
  private tagDf = new Int32Array(0);
  private excludeCache: { ids: ReadonlySet<string> | undefined; mask: Uint8Array } | null = null;

  constructor(bundle: SearchBundle, vectors: PackedVectors | null) {
    this.bundle = bundle;
    this.vectors = vectors;
    bundle.docs.forEach((d, i) => this.bundleRow.set(d.id, i));
  }

  get size(): number {
    return this.docs.length;
  }

  get hasVectors(): boolean {
    return !!this.vectors;
  }

  // Vectors that arrived after the text (they're the bigger download).
  setVectors(vectors: PackedVectors): void {
    this.vectors = vectors;
    this.semCache = this.prfCache = this.simCache = this.boardCache = this.centre = null;
  }

  // The library's mean and inverse covariance, for boards; it comes when
  // the first board is searched.
  setWhitening(w: Whitening | null): void {
    this.whitening = w && this.vectors && w.dims === this.vectors.dims ? w : null;
    this.boardCache = null;
  }

  // From the bundle, else from the doc the app built (`extra`); null when
  // neither knows the clip.
  describe(id: string, extra?: PoolDoc): ClipInfo | null {
    const row = this.bundleRow.get(id);
    const d = row !== undefined ? this.bundle.docs[row] : extra?.doc;
    if (!d) return null;
    const page = row !== undefined ? (d.page >= 0 ? this.bundle.pages[d.page] : null) : (extra?.page ?? null);
    const tags = d.tags.filter((t) => t.startsWith('technique:') || t.startsWith('use:')).map(tagText);
    return {
      title: page?.title || d.title,
      studios: page?.studios ?? [],
      ...(page?.client ? { client: page.client } : {}),
      ...(page?.year ? { year: page.year } : {}),
      ...(page ? { site: this.bundle.sites[page.site] ?? (extra?.siteName || page.site) } : {}),
      projectTypes: page?.projectTypes ?? [],
      tags,
      ...(d.caption ? { caption: d.caption } : {}),
    };
  }

  private pageTokens(i: number) {
    let t = this.pageCache.get(i);
    if (!t) {
      const p = this.bundle.pages[i];
      t = pageTokensOf(p, this.bundle.sites[p.site] ?? '');
      this.pageCache.set(i, t);
    }
    return t;
  }

  // The Feed's clips in display (shuffled) order. The same clips in a new
  // order (a reshuffle) only reorder; a changed set, or a changed doc from
  // the app, rebuilds the index.
  setPool(pool: PoolItem[]): void {
    const same = pool.length === this.docs.length && pool.every((p) => this.docIndex.has(p.id) && this.revs.get(p.id) === p.extra?.rev);
    if (!same) this.build(pool);
    this.pos = new Int32Array(this.docs.length);
    pool.forEach((p, i) => (this.pos[this.docIndex.get(p.id)!] = i));
  }

  private build(pool: PoolItem[]): void {
    const fieldTokens: string[][][] = [];
    const facetValues: string[][][] = FACET_KEYS.map(() => []);
    const tagIds = new Map<string, number>();
    const tagStart: number[] = [];
    const tagVals: number[] = [];
    this.revs = new Map(pool.filter((p) => p.extra).map((p) => [p.id, p.extra!.rev]));
    let pageKeys = 0;
    this.docs = pool.map((item) => {
      const row = this.bundleRow.get(item.id);
      // The bundle wins; the app's own doc covers what it doesn't.
      const own = row === undefined ? item.extra : undefined;
      const d = row !== undefined ? this.bundle.docs[row] : (own?.doc ?? null);
      const page = own ? own.page : d && d.page >= 0 ? this.bundle.pages[d.page] : null;
      const tags = d?.tags ?? [];
      const f: Partial<Record<FacetKey, string[]>> = {
        aspect: [aspectOf(d?.width ?? item.width, d?.height ?? item.height)],
        duration: [durationOf(d?.duration ?? item.duration)],
      };
      if (page) {
        f.studio = page.studios;
        if (page.client) f.client = [page.client];
        f.site = [this.bundle.sites[page.site] ?? own?.siteName ?? page.site];
        f.projectType = page.projectTypes;
        f.sector = page.sectors;
        if (page.year) f.year = [String(page.year)];
      }
      const colors = new Set<string>();
      for (const t of tags) {
        const c = t.indexOf(':');
        const group = t.slice(0, c);
        if (group === 'visual') for (const x of colorsOfTag(t)) colors.add(x);
        else (f[group as FacetKey] ??= []).push(t.slice(c + 1));
      }
      if (colors.size) f.color = [...colors];
      FACET_KEYS.forEach((k, fi) => facetValues[fi].push(f[k] ?? []));
      tagStart.push(tagVals.length);
      for (const t of new Set(tags)) {
        let id = tagIds.get(t);
        if (id === undefined) tagIds.set(t, (id = tagIds.size));
        tagVals.push(id);
      }

      // Page fields repeat for every clip on the page: tokenise them once.
      const pageToks = !page ? null : own ? pageTokensOf(page, own.siteName) : this.pageTokens(d!.page);
      const toks = [
        tokens(`${d?.title ?? item.name} . ${page?.title ?? ''}`),
        pageToks?.who ?? [],
        tokens(tags.map(tagText).join(' . ')),
        pageToks?.meta ?? [],
        tokens(d?.caption ?? ''),
        pageToks?.description ?? [],
      ];
      fieldTokens.push(toks);
      return {
        id: item.id,
        vrow: row ?? -1,
        added: d?.added || item.added,
        year: page?.year ?? 0,
        page: !own && d && d.page >= 0 ? d.page : -1 - pageKeys++,
        hay: ` ${toks.map((t) => t.join(' ')).join(' | ')} `,
      };
    });
    const n = this.docs.length;
    this.docIndex = new Map(this.docs.map((d, i) => [d.id, i]));
    tagStart.push(tagVals.length);
    this.tagIds = tagIds;
    this.tagStart = Int32Array.from(tagStart);
    this.tagVals = Int32Array.from(tagVals);
    this.tagDf = new Int32Array(tagIds.size);
    for (const t of this.tagVals) this.tagDf[t]++;

    // BM25F: per doc and term, sum each field's length-normalised count.
    const avg = FIELDS.map((_, f) => fieldTokens.reduce((s, ft) => s + ft[f].length, 0) / Math.max(1, n) || 1);
    const lists = new Map<string, { docs: number[]; sat: number[] }>();
    const tf = new Map<string, number>();
    fieldTokens.forEach((ft, doc) => {
      tf.clear();
      ft.forEach((toks, f) => {
        const { w, b } = FIELDS[f];
        const norm = 1 - b + (b * toks.length) / avg[f];
        for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + w / norm);
      });
      for (const [t, x] of tf) {
        let p = lists.get(t);
        if (!p) lists.set(t, (p = { docs: [], sat: [] }));
        p.docs.push(doc);
        p.sat.push((x * (K1 + 1)) / (x + K1));
      }
    });
    this.postings = new Map();
    for (const [t, p] of lists)
      this.postings.set(t, { docs: Int32Array.from(p.docs), sat: Float32Array.from(p.sat), idf: Math.log(1 + (n - p.docs.length + 0.5) / (p.docs.length + 0.5)) });
    this.terms = [...this.postings.keys()].sort();

    this.columns = facetValues.map((perDoc) => {
      const ids = new Map<string, number>();
      const values: string[] = [];
      const start = new Int32Array(n + 1);
      const vals: number[] = [];
      perDoc.forEach((vs, i) => {
        start[i] = vals.length;
        for (const v of vs) {
          let id = ids.get(v);
          if (id === undefined) {
            ids.set(v, (id = values.length));
            values.push(v);
          }
          vals.push(id);
        }
      });
      start[n] = vals.length;
      const pool = new Int32Array(values.length);
      for (const v of vals) pool[v]++;
      const folded = new Map<string, number>();
      values.forEach((v, id) => {
        const k = v.toLowerCase();
        if (!folded.has(k) || pool[id] > pool[folded.get(k)!]) folded.set(k, id);
      });
      return { values, ids, folded, start, vals: Int32Array.from(vals), pool };
    });
    this.semCache = this.prfCache = this.simCache = this.boardCache = this.excludeCache = null;
  }

  // ---- query terms ------------------------------------------------------------------

  private prefixed(prefix: string, limit: number): string[] {
    let lo = 0;
    let hi = this.terms.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.terms[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    const out: string[] = [];
    for (let i = lo; i < this.terms.length && this.terms[i].startsWith(prefix); i++) if (this.terms[i] !== prefix) out.push(this.terms[i]);
    // The most common completions: "an" -> animation before anaglyph.
    return out.sort((a, b) => this.postings.get(b)!.docs.length - this.postings.get(a)!.docs.length).slice(0, limit);
  }

  // The index terms a query word matches, each with a weight.
  private expand(term: string, fuzz: number, isLast: boolean): Map<string, number> {
    const out = new Map<string, number>();
    if (this.postings.has(term)) out.set(term, 1);
    if (isLast || (fuzz >= 0.25 && term.length >= 3)) for (const t of this.prefixed(term, isLast && term.length < 3 ? 12 : 40)) out.set(t, isLast ? 0.85 : 0.7);
    // Half a suffix typed ("animati"): the stem it's heading for ("animat").
    if (isLast) for (let k = term.length - 1; k >= Math.max(4, term.length - 3); k--) if (this.postings.has(term.slice(0, k))) out.set(term.slice(0, k), 0.85);
    // Typos only for words the library doesn't know: "nike" is not a typo of "bike".
    if (fuzz >= 0.25 && term.length >= 4 && !this.postings.has(term)) {
      const max = fuzz >= 0.6 && term.length >= 7 ? 2 : 1;
      for (const t of this.terms) {
        if (out.has(t) || t.length < 3 || Math.abs(t.length - term.length) > max) continue;
        const d = editDistance(term, t, max);
        if (d <= max) out.set(t, d === 1 ? 0.55 : 0.4);
      }
    }
    return out;
  }

  // An unknown word as two known ones, the split whose rarer half is most
  // common; null if none.
  private split(word: string): string[] | null {
    if (word.length < 6 || this.postings.has(word)) return null;
    let best: [string, string, number] | null = null;
    for (let k = 3; k <= word.length - 3; k++) {
      const a = this.postings.get(word.slice(0, k));
      const b = this.postings.get(token(word.slice(k)));
      if (!a || !b) continue;
      const df = Math.min(a.docs.length, b.docs.length);
      if (!best || df > best[2]) best = [word.slice(0, k), token(word.slice(k)), df];
    }
    return best ? [best[0], best[1]] : null;
  }

  private resolveFacet(fi: number, raw: string): number | null {
    const col = this.columns[fi];
    if (!col) return null;
    const key = FACET_KEYS[fi];
    const q = normalize(raw).replace(/[-_]+/g, ' ');
    let best: [number, number] | null = null;
    col.values.forEach((v, id) => {
      const l = normalize(valueLabel(key, v));
      const s = l === q || normalize(v) === q ? 3 : l.startsWith(q) ? 2 : l.includes(q) ? 1 : 0;
      if (s && (!best || s > best[1] || (s === best[1] && col.pool[id] > col.pool[best[0]]))) best = [id, s];
    });
    return best ? best[0] : null;
  }

  // ---- search -------------------------------------------------------------------------

  // queryVector: the embedded text; undefined while it's on its way, null
  // when there is none to be had.
  // partial: the vector covers only some of the text (the rest is on its way).
  // board: the clips on q.board; without them the board is ignored.
  search(
    q: SearchQuery,
    opts: { queryVector?: Float32Array | null; partial?: boolean; exclude?: ReadonlySet<string>; board?: readonly BoardItem[] | null } = {},
  ): SearchResult {
    const t0 = performance.now();
    const docs = this.docs;
    const n = docs.length;
    const fuzz = Math.min(1, Math.max(0, q.fuzziness));
    const parsed = parseText(q.text);

    // Facets from the chips and from `field:value` text, as value-id masks.
    const want: (Uint8Array | null)[] = this.columns.map(() => null);
    const select = (fi: number, id: number) => ((want[fi] ??= new Uint8Array(this.columns[fi].values.length))[id] = 1);
    const lookup = (fi: number, v: string) => this.columns[fi]?.ids.get(v) ?? this.columns[fi]?.folded.get(v.toLowerCase());
    FACET_KEYS.forEach((k, fi) => {
      for (const v of q.filters[k] ?? []) {
        const id = lookup(fi, v);
        if (id !== undefined) select(fi, id);
      }
    });
    // Excluded values, from notFilters and `-field:value` text.
    const unwant: (Uint8Array | null)[] = this.columns.map(() => null);
    const deselect = (fi: number, id: number) => ((unwant[fi] ??= new Uint8Array(this.columns[fi].values.length))[id] = 1);
    FACET_KEYS.forEach((k, fi) => {
      for (const v of q.notFilters?.[k] ?? []) {
        const id = lookup(fi, v);
        if (id !== undefined) deselect(fi, id);
      }
    });
    const resolved: SearchResult['parsed'] = [];
    for (const { facet, raw, neg } of parsed.facets) {
      const fi = FACET_KEYS.indexOf(facet);
      const id = this.resolveFacet(fi, raw);
      resolved.push({ facet, raw, value: id === null ? null : this.columns[fi].values[id], neg });
      if (id === null) continue;
      if (neg) deselect(fi, id);
      else select(fi, id);
    }
    const active: number[] = [];
    want.forEach((w, fi) => w && active.push(fi));
    // Selected values that no doc carries (a stale filter) match nothing.
    const missing = FACET_KEYS.some((k, fi) => (q.filters[k] ?? []).some((v) => lookup(fi, v) === undefined));

    // Per doc: how many facets it fails, and which (when one), so each
    // facet's counts can ignore its own selection.
    const live = this.liveMask(opts.exclude);
    unwant.forEach((u, fi) => {
      if (!u) return;
      const { start, vals } = this.columns[fi];
      for (let i = 0; i < n; i++)
        for (let j = start[i]; j < start[i + 1]; j++)
          if (u[vals[j]]) {
            live[i] = 0;
            break;
          }
    });

    // Terms: the pills, then the typed text. Negated ones become bans,
    // which apply with or without other words.
    const units: Unit[] = [];
    const bans: Ban[] = [...parsed.negs];
    for (const p of q.pills ?? []) {
      const pp = parseText(p.text);
      if (!pp.terms.length) continue;
      if (p.neg) bans.push({ terms: pp.terms, phrases: pp.phrases });
      else units.push({ terms: pp.terms, phrases: pp.phrases, op: p.op });
    }
    const typed = parsed.units.map((u) => ({ ...u }));
    if (typed.length && typed[0].op === 'near' && q.nextOp) typed[0].op = q.nextOp;
    units.push(...typed);
    // "stopmotion" the library writes as "stop motion": a word it doesn't
    // know that splits into two it does matches them as a phrase. Not the
    // word still being typed.
    const typingLast = typed.length > 0 && !/\s$/.test(q.text);
    units.forEach((u, ui) => {
      if (u.terms.length !== 1 || (typingLast && ui === units.length - 1)) return;
      const split = this.split(u.terms[0]);
      if (split) units[ui] = { ...u, terms: split, phrases: [...u.phrases, split] };
    });
    for (const b of bans) {
      const need = new Set(b.terms);
      const has = new Uint8Array(n);
      for (const t of need) for (const d of this.postings.get(t)?.docs ?? []) has[d]++;
      for (let i = 0; i < n; i++) if (has[i] === need.size && b.phrases.every((ph) => docs[i].hay.includes(` ${ph.join(' ')} `))) live[i] = 0;
    }

    const fails = new Uint8Array(n);
    const failed = new Int8Array(n).fill(-1);
    for (const fi of active) {
      const { start, vals } = this.columns[fi];
      const w = want[fi]!;
      for (let i = 0; i < n; i++) {
        let hit = false;
        for (let j = start[i]; j < start[i + 1]; j++)
          if (w[vals[j]]) {
            hit = true;
            break;
          }
        if (!hit) {
          fails[i]++;
          failed[i] = fi;
        }
      }
    }
    if (missing) fails.fill(NF);

    // ---- text
    const textOn = units.length > 0;
    const lex = new Float32Array(n);
    const cover = new Float32Array(n);
    const ok = new Uint8Array(n);
    if (textOn) {
      // Is the last typed word still being typed (no space after it)?
      const typing = typed.length > 0 && !/\s$/.test(q.text);
      const needCover = fuzz <= 0.15 ? 0.999 : 1 - ((fuzz - 0.15) / 0.85) * 0.66;
      const best = new Float32Array(n);
      // A unit's score per doc (0: no match) and weight.
      const scoreUnit = (u: Unit, last: boolean): { s: Float32Array; idf: number } => {
        const s = new Float32Array(n);
        const got = new Float32Array(n);
        let idfSum = 0;
        u.terms.forEach((term, ti) => {
          const exp = this.expand(term, fuzz, last && ti === u.terms.length - 1);
          // The word's weight: its own idf, else that of its likeliest reading.
          let idf = this.postings.get(term)?.idf ?? 0;
          if (!idf) {
            let df = 0;
            for (const [t, w] of exp) {
              const p = this.postings.get(t)!;
              if (p.docs.length * w > df) [df, idf] = [p.docs.length * w, p.idf];
            }
          }
          idf = Math.max(0.5, idf || 3);
          idfSum += idf;
          best.fill(0);
          for (const [t, weight] of exp) {
            const p = this.postings.get(t)!;
            const k = weight * p.idf;
            for (let j = 0; j < p.docs.length; j++) {
              const x = k * p.sat[j];
              if (x > best[p.docs[j]]) best[p.docs[j]] = x;
            }
          }
          for (let i = 0; i < n; i++)
            if (best[i] > 0) {
              s[i] += best[i];
              got[i] += idf;
            }
        });
        // A unit of several words needs as many of them as the whole query would.
        for (let i = 0; i < n; i++) {
          if (!s[i]) continue;
          if (got[i] / idfSum < needCover || !u.phrases.every((ph) => docs[i].hay.includes(` ${ph.join(' ')} `))) s[i] = 0;
        }
        return { s, idf: idfSum };
      };

      // `or` merges a unit into the clause before it; `+` requires the
      // clauses on both sides.
      const clauses: { s: Float32Array; idf: number; required: boolean }[] = [];
      units.forEach((u, ui) => {
        const { s, idf } = scoreUnit(u, typing && ui === units.length - 1);
        const prev = clauses[clauses.length - 1];
        if (u.op === 'or' && prev) {
          for (let i = 0; i < n; i++) if (s[i] > prev.s[i]) prev.s[i] = s[i];
          prev.idf = Math.max(prev.idf, idf);
          return;
        }
        if (u.op === 'and' && prev) prev.required = true;
        clauses.push({ s, idf, required: u.op === 'and' && !!prev });
      });
      const idfTotal = clauses.reduce((a, c) => a + c.idf, 0);
      const failed = new Uint8Array(n);
      for (const c of clauses)
        for (let i = 0; i < n; i++) {
          if (c.s[i] > 0) {
            lex[i] += c.s[i];
            cover[i] += c.idf;
          } else if (c.required) failed[i] = 1;
        }
      // The whole query in order earns a bonus.
      const all = units.flatMap((u) => u.terms);
      const whole = all.length > 1 && !units.some((u) => u.op === 'or') ? ` ${all.join(' ')} ` : null;
      for (let i = 0; i < n; i++) {
        if (!lex[i]) continue;
        cover[i] /= idfTotal;
        if (whole && docs[i].hay.includes(whole)) lex[i] *= 1.5;
        ok[i] = !failed[i] && cover[i] >= needCover ? 1 : 0;
      }
    }
    let lexMax = 0;
    for (let i = 0; i < n; i++) if (ok[i] && live[i] && lex[i] > lexMax) lexMax = lex[i];

    // ---- looks
    let semantic: SemanticState = 'off';
    let sem: Float32Array | null = null;
    let prf: Float32Array | null = null;
    let sim: Float32Array | null = null;
    // The client embeds the same text: pills and typed words, syntax removed.
    const plain = embeddingText(searchText(q));
    if (this.vectors && textOn && plain) {
      if (opts.queryVector) {
        semantic = opts.partial ? 'pending' : 'on';
        // The vector is a mix of the pieces that have arrived, so key on it.
        const v = opts.queryVector;
        const key = `${plain}|${v.length}|${v[0]}|${v[1]}|${v[v.length - 1]}`;
        if (this.semCache?.key === key) sem = this.semCache.z;
        else {
          sem = this.zScores(opts.queryVector);
          this.semCache = { key, z: sem };
        }
      } else if (opts.queryVector === undefined) semantic = 'pending';
    }
    if (this.vectors && textOn && fuzz >= 0.4) {
      // The best text matches, as one "more like these" vector.
      const top: number[] = [];
      for (let i = 0; i < n; i++) if (ok[i] && live[i] && docs[i].vrow >= 0) top.push(i);
      top.sort((a, b) => lex[b] - lex[a] || a - b);
      const seeds = top.slice(0, 12);
      if (seeds.length >= 3) {
        const key = seeds.join(',');
        if (this.prfCache?.key !== key) this.prfCache = { key, z: this.zScores(this.centroid(seeds.map((i) => docs[i].vrow), seeds.map((i) => lex[i]))) };
        prf = this.prfCache.z;
      }
    }
    const similarRows = q.similar.map((id) => this.bundleRow.get(id)).filter((r): r is number => r !== undefined);
    const similarSet = new Set(q.similar);
    if (this.vectors && similarRows.length) {
      const key = similarRows.join(',');
      if (this.simCache?.key !== key) this.simCache = { key, z: this.zScores(this.centroid(similarRows)) };
      sim = this.simCache.z;
    }
    // The board: what's on it, and how the rest would fit.
    let onBoard: Set<string> | null = null;
    let fit: BoardFit | null = null;
    let boardInfo: SearchResult['board'] = null;
    if (q.board && opts.board) {
      // One entry per clip, in the first frame it's in.
      const frameOf = new Map<string, string | null>();
      for (const it of opts.board) if (!frameOf.has(it.id)) frameOf.set(it.id, it.frame);
      onBoard = new Set(frameOf.keys());
      const clips = [...frameOf].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, frame]) => {
        const row = this.bundleRow.get(id);
        return { id, frame, row: row !== undefined && this.vectors && this.vectors.scales[row] > 0 ? row : -1, tags: this.tagsOf(id) };
      });
      const compared = clips.filter((c) => c.row >= 0).length;
      const tagged = clips.filter((c) => c.tags.length).length;
      if (compared || tagged) {
        const key = `${this.whitening ? 'w' : 'c'}|${clips.map((c) => `${c.id}:${c.row}:${c.frame ?? ''}:${c.tags.length}`).join(',')}`;
        if (this.boardCache?.key !== key) this.boardCache = this.boardFit(key, clips);
        fit = this.boardCache;
      }
      boardInfo = { clips: onBoard.size, compared, tagged, strands: fit?.share.length ?? 0, whitened: compared > 0 && !!this.whitening };
    }

    // Fuzziness sets how far above the crowd a clip must look to get in on
    // looks alone: nothing at Exact, the top ~0.1% at 0.35, ~10% at 1.
    const tau = fuzz < 0.35 ? Infinity : 3.2 - ((fuzz - 0.35) / 0.65) * 1.95;
    const tauSim = 3.5 - fuzz * 2.5;

    const score = new Float32Array(n);
    const match = new Uint8Array(n); // 1 text, 2 looks
    for (let i = 0; i < n; i++) {
      if (!live[i]) continue;
      const v = docs[i].vrow >= 0;
      let s = 0;
      if (textOn) {
        const looks = v ? Math.max(sem ? sem[i] : -9, prf ? prf[i] : -9) : -9;
        if (ok[i]) match[i] = 1;
        else if (looks >= tau) match[i] = 2;
        else continue;
        if (ok[i]) s += 3 * (lex[i] / lexMax) * cover[i] + 1;
        if (sem && v) s += 0.6 * Math.max(-2, Math.min(6, sem[i]));
        if (prf && v) s += 0.35 * Math.max(-2, Math.min(6, prf[i]));
      } else match[i] = 1;
      if (similarRows.length) {
        if (similarSet.has(docs[i].id)) s += 100;
        else if (!sim || !v || sim[i] < tauSim) {
          match[i] = 0;
          continue;
        } else s += 0.8 * sim[i];
        if (!textOn) match[i] = 2;
      }
      if (onBoard) {
        if (onBoard.has(docs[i].id) || !fit || fit.fit[i] < tauSim) {
          match[i] = 0;
          continue;
        }
        s += 0.8 * fit.fit[i];
        if (!textOn && !similarRows.length) match[i] = 2;
      }
      score[i] = s;
    }

    // ---- facet counts, over what the text lets through
    const facets: SearchResult['facets'] = {};
    this.columns.forEach((col, fi) => {
      const counts = new Int32Array(col.values.length);
      const { start, vals } = col;
      for (let i = 0; i < n; i++) {
        if (!match[i] || fails[i] > 1 || (fails[i] === 1 && failed[i] !== fi)) continue;
        for (let j = start[i]; j < start[i + 1]; j++) counts[vals[j]]++;
      }
      const out: [string, number][] = [];
      counts.forEach((c, id) => (c || want[fi]?.[id]) && out.push([col.values[id], c]));
      for (const v of q.filters[FACET_KEYS[fi]] ?? []) if (lookup(fi, v) === undefined) out.push([v, 0]);
      facets[FACET_KEYS[fi]] = sortValues(FACET_KEYS[fi], out);
    });

    // ---- order
    const hits: number[] = [];
    let textMatches = 0;
    let total = 0;
    for (let i = 0; i < n; i++) {
      total += live[i];
      if (match[i] && !fails[i]) {
        hits.push(i);
        if (match[i] === 1 && textOn) textMatches++;
      }
    }
    const pos = this.pos;
    if (q.sort === 'newest') hits.sort((a, b) => docs[b].year - docs[a].year || docs[b].added - docs[a].added || pos[a] - pos[b]);
    else if (q.sort === 'relevance' && (textOn || similarRows.length || fit)) {
      hits.sort((a, b) => score[b] - score[a] || pos[a] - pos[b]);
      spread(hits, score, docs, fit);
    }
    else hits.sort((a, b) => pos[a] - pos[b]);

    return {
      ids: hits.map((i) => docs[i].id),
      total,
      textMatches,
      facets,
      suggestions: q.text.trim() ? this.suggest(q.text, want, this.filteredCounts(live, fails)) : [],
      semantic,
      parsed: resolved,
      text: q.text,
      board: boardInfo,
      ms: performance.now() - t0,
    };
  }

  // Per facet value, the docs that pass every filter: what picking that
  // value as well would leave (before text).
  private filteredCounts(live: Uint8Array, fails: Uint8Array): Int32Array[] {
    return this.columns.map(({ values, start, vals }) => {
      const counts = new Int32Array(values.length);
      for (let i = 0; i < live.length; i++) if (live[i] && !fails[i]) for (let j = start[i]; j < start[i + 1]; j++) counts[vals[j]]++;
      return counts;
    });
  }

  // 1 for docs in the pool and not excluded. Cached per exclude set.
  private liveMask(exclude: ReadonlySet<string> | undefined): Uint8Array {
    if (!this.excludeCache || this.excludeCache.ids !== exclude || this.excludeCache.mask.length !== this.docs.length) {
      const mask = new Uint8Array(this.docs.length).fill(1);
      if (exclude) for (const id of exclude) {
        const i = this.docIndex.get(id);
        if (i !== undefined) mask[i] = 0;
      }
      this.excludeCache = { ids: exclude, mask };
    }
    return this.excludeCache.mask.slice();
  }

  // Cosine of every doc's vector with `v`, as z-scores over the pool.
  private zScores(v: Float32Array): Float32Array {
    return this.zScoresMany([v])[0];
  }

  // The same for several vectors in one pass over the pool's vectors.
  private zScoresMany(vs: Float32Array[]): Float32Array[] {
    const { dims, scales, data } = this.vectors!;
    const docs = this.docs;
    const nv = vs.length;
    const out = vs.map(() => new Float32Array(docs.length));
    const sum = new Float64Array(nv);
    const sq = new Float64Array(nv);
    let m = 0;
    for (let i = 0; i < docs.length; i++) {
      const r = docs[i].vrow;
      if (r < 0 || !scales[r]) continue;
      const o = r * dims;
      for (let j = 0; j < nv; j++) {
        const v = vs[j];
        let s = 0;
        for (let k = 0; k < dims; k++) s += v[k] * data[o + k];
        s *= scales[r];
        out[j][i] = s;
        sum[j] += s;
        sq[j] += s * s;
      }
      m++;
    }
    return out.map((o, j) => {
      const mean = sum[j] / Math.max(1, m);
      const sd = Math.sqrt(Math.max(1e-12, sq[j] / Math.max(1, m) - mean * mean));
      for (let i = 0; i < docs.length; i++) o[i] = docs[i].vrow >= 0 ? (o[i] - mean) / sd : -9;
      return o;
    });
  }

  // A bundle row's vector, dequantised and normalised.
  private unit(r: number): Float32Array {
    const { dims, scales, data } = this.vectors!;
    const v = new Float32Array(dims);
    let norm = 0;
    for (let k = 0; k < dims; k++) norm += (v[k] = data[r * dims + k] * scales[r]) ** 2;
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < dims; k++) v[k] /= norm;
    return v;
  }

  // The library's mean vector, the look every clip shares a little of.
  private libraryCentre(): Float32Array {
    if (this.whitening) return this.whitening.mean;
    if (this.centre) return this.centre;
    const { dims, scales, data } = this.vectors!;
    const c = new Float32Array(dims);
    const n = scales.length;
    for (let r = 0; r < n; r++) if (scales[r]) for (let k = 0; k < dims; k++) c[k] += data[r * dims + k] * scales[r];
    for (let k = 0; k < dims; k++) c[k] /= n || 1;
    return (this.centre = c);
  }

  // A clip's tags as ids in the pool's tag column: from the pool, else from
  // the bundle (a board's clip needn't be in the Feed).
  private tagsOf(id: string): number[] {
    const i = this.docIndex.get(id);
    if (i !== undefined) return Array.from(this.tagVals.subarray(this.tagStart[i], this.tagStart[i + 1]));
    const row = this.bundleRow.get(id);
    if (row === undefined) return [];
    return this.bundle.docs[row].tags.map((t) => this.tagIds.get(t)).filter((t): t is number => t !== undefined);
  }

  // How much each doc shares the tags most telling of `lists` (one per
  // clip): the BOARD_FIT.tagTerms tags with the highest share of the clips
  // times idf, summed over the doc's tags, as z-scores. Null without tags.
  private tagScores(lists: number[][]): Float32Array | null {
    const withTags = lists.filter((l) => l.length);
    if (!withTags.length) return null;
    const n = this.docs.length;
    const tf = new Map<number, number>();
    for (const l of withTags) for (const t of l) tf.set(t, (tf.get(t) ?? 0) + 1);
    const top = [...tf]
      .map(([t, c]) => [t, (c / withTags.length) * Math.log(n / Math.max(1, this.tagDf[t]))] as const)
      .filter(([, w]) => w > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, BOARD_FIT.tagTerms);
    if (!top.length) return null;
    const weight = new Float32Array(this.tagDf.length);
    for (const [t, w] of top) weight[t] = w;
    const out = new Float32Array(n);
    let sum = 0;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = this.tagStart[i]; j < this.tagStart[i + 1]; j++) s += weight[this.tagVals[j]];
      out[i] = s;
      sum += s;
      sq += s * s;
    }
    const mean = sum / Math.max(1, n);
    const sd = Math.sqrt(Math.max(1e-12, sq / Math.max(1, n) - mean * mean));
    for (let i = 0; i < n; i++) out[i] = (out[i] - mean) / sd;
    return out;
  }

  // How well each doc would fit a board. The board's clips fall into
  // strands (its frames, else by look); a clip scores by the strand it fits
  // best (BOARD_FIT.strand) and the board as a whole (the rest): close to
  // one part of the board is enough, and one between parts gains a little.
  // A strand's score is its look and its tags (BOARD_FIT.tags). Its look is
  // the direction from the library's mean to the strand's, whitened when
  // the whitening has come, so what every clip shares (and the clips that
  // look a bit like everything) counts for nothing. Clips without vectors,
  // on the board or off it, go by tags alone. The blend is then put back in
  // z-scores over the clips that aren't on the board, so the fuzziness bar
  // means what it does for Similar: a board's own clips are far above the
  // crowd, and in a small library they'd stretch the scale until nothing
  // else reached the bar.
  private boardFit(key: string, clips: { id: string; frame: string | null; row: number; tags: number[] }[]): BoardFit {
    const n = this.docs.length;
    const looks = clips.filter((c) => c.row >= 0);
    const T = BOARD_FIT.tags;
    let strands: Strand[] = [];
    let visWhole: Float32Array | null = null;
    let visParts: Float32Array[] = [];
    if (looks.length) {
      const vs = looks.map((c) => this.unit(c.row));
      strands = boardStrands(
        vs,
        looks.map((c) => c.frame),
      );
      const mid = this.libraryCentre();
      const w = this.whitening;
      const direction = (members: number[]) => {
        const m = new Float32Array(mid.length);
        for (const i of members) for (let k = 0; k < m.length; k++) m[k] += vs[i][k] / members.length;
        if (w) return whitened(w, m);
        for (let k = 0; k < m.length; k++) m[k] -= mid[k];
        return m;
      };
      const all = vs.map((_, i) => i);
      [visWhole, ...visParts] = this.zScoresMany([direction(all), ...(strands.length > 1 ? strands.map((st) => direction(st.members)) : [])]);
    }
    const tagWhole = this.tagScores(clips.map((c) => c.tags));
    const tagParts = strands.length > 1 ? strands.map((st) => this.tagScores(st.members.map((i) => looks[i].tags))) : [];
    const mix = (vis: number, tag: Float32Array | null, i: number) => (tag ? (1 - T) * vis + T * tag[i] : vis);

    const fit = new Float32Array(n);
    const strand = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const seen = visWhole && this.docs[i].vrow >= 0;
      if (!seen) {
        fit[i] = tagWhole ? tagWhole[i] : -9;
        continue;
      }
      const whole = mix(visWhole![i], tagWhole, i);
      if (visParts.length < 2) {
        fit[i] = whole;
        continue;
      }
      let best = -Infinity;
      for (let c = 0; c < visParts.length; c++) {
        const sc = mix(visParts[c][i], tagParts[c], i);
        if (sc > best) {
          best = sc;
          strand[i] = c;
        }
      }
      fit[i] = BOARD_FIT.strand * best + (1 - BOARD_FIT.strand) * whole;
    }
    const on = new Set(clips.map((c) => c.id));
    let m = 0;
    let sum = 0;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      if (fit[i] <= -8 || on.has(this.docs[i].id)) continue;
      sum += fit[i];
      sq += fit[i] * fit[i];
      m++;
    }
    if (m > 1) {
      const mean = sum / m;
      const sd = Math.sqrt(Math.max(1e-12, sq / m - mean * mean));
      for (let i = 0; i < n; i++) if (fit[i] > -8) fit[i] = (fit[i] - mean) / sd;
    }
    return { key, fit, strand, share: visParts.length > 1 ? Float32Array.from(strands, (st) => st.members.length / looks.length) : new Float32Array(0) };
  }

  // Weighted mean of bundle rows' vectors, normalised.
  private centroid(rows: number[], weights?: number[]): Float32Array {
    const { dims, scales, data } = this.vectors!;
    const c = new Float32Array(dims);
    rows.forEach((r, j) => {
      const w = (weights?.[j] ?? 1) * scales[r];
      for (let k = 0; k < dims; k++) c[k] += w * data[r * dims + k];
    });
    let norm = 0;
    for (const x of c) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < dims; k++) c[k] /= norm;
    return c;
  }

  // ---- suggestions -----------------------------------------------------------------------

  // Facet values for what's being typed: the whole text, else its last word.
  // `counts` (per facet value) defaults to the whole pool; values with none
  // aren't offered.
  suggest(text: string, selected: (Uint8Array | null)[] = [], counts: Int32Array[] = this.columns.map((c) => c.pool), limit = 8): Suggestion[] {
    const raw = normalize(text).trim();
    if (!raw || /^-|:/.test(raw.split(/\s+/).pop() ?? '')) return [];
    const parts = raw.split(/\s+/);
    const tries: [string, Suggestion['replace']][] = [[raw, 'all']];
    if (parts.length > 1) tries.push([parts[parts.length - 1], 'last']);
    const out: (Suggestion & { rank: number })[] = [];
    const seen = new Set<string>();
    for (const [q, replace] of tries) {
      if (q.length < 2 && replace === 'last') continue;
      this.columns.forEach((col, fi) => {
        const facet = FACET_KEYS[fi];
        col.values.forEach((value, id) => {
          const count = counts[fi][id];
          if (!count || selected[fi]?.[id] || seen.has(`${fi}:${id}`)) return;
          const label = valueLabel(facet, value);
          const l = normalize(label);
          const quality = l === q ? 4 : l.startsWith(q) ? 3 : l.split(/[^a-z0-9]+/).some((w) => w.startsWith(q)) ? 2 : q.length >= 3 && l.includes(q) ? 1 : 0;
          if (!quality) return;
          seen.add(`${fi}:${id}`);
          out.push({ facet, value, label, count, replace, rank: quality * 10 + Math.log2(1 + count) + (replace === 'all' ? 5 : 0) });
        });
      });
    }
    return out
      .sort((a, b) => b.rank - a.rank)
      .slice(0, limit)
      .map(({ rank: _rank, ...s }) => s);
  }
}

// The mean of unit vectors, normalised.
function meanUnit(vs: Float32Array[]): Float32Array {
  const c = new Float32Array(vs[0].length);
  for (const v of vs) for (let k = 0; k < c.length; k++) c[k] += v[k];
  let norm = 0;
  for (const x of c) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let k = 0; k < c.length; k++) c[k] /= norm;
  return c;
}

const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let k = 0; k < a.length; k++) s += a[k] * b[k];
  return s;
};

// A strand of a board: the centre of its clips' unit vectors, and which
// clips they are.
export interface Strand {
  centre: Float32Array;
  members: number[];
}

const MAX_STRANDS = 6;

// The strand whose centre each clip is nearest.
const nearest = (v: Float32Array, strands: Strand[]) => {
  let best = 0;
  for (let c = 1; c < strands.length; c++) if (dot(v, strands[c].centre) > dot(v, strands[best].centre)) best = c;
  return best;
};

// A board's clips as a few strands of look: spherical k-means, k about
// sqrt(n / 2) up to 6, seeded from the clip nearest the middle and then
// each clip farthest from the seeds so far, so the result is the same every
// time. A strand of one clip, on a board big enough to have real ones, is
// an outlier: it joins its nearest strand.
export function strandsOf(vs: Float32Array[]): Strand[] {
  const n = vs.length;
  const k = n < 4 ? 1 : Math.min(MAX_STRANDS, Math.round(Math.sqrt(n / 2)));
  const mid = meanUnit(vs);
  if (k === 1) return [{ centre: mid, members: vs.map((_, i) => i) }];
  let first = 0;
  vs.forEach((v, i) => dot(v, mid) > dot(vs[first], mid) && (first = i));
  let centres = [vs[first]];
  const near = vs.map((v) => dot(v, vs[first]));
  while (centres.length < k) {
    let far = 0;
    near.forEach((s, i) => s < near[far] && (far = i));
    centres.push(vs[far]);
    vs.forEach((v, i) => (near[i] = Math.max(near[i], dot(v, vs[far]))));
  }
  const label = new Int32Array(n);
  for (let iter = 0; iter < 12; iter++) {
    let moved = false;
    vs.forEach((v, i) => {
      let best = 0;
      for (let c = 1; c < centres.length; c++) if (dot(v, centres[c]) > dot(v, centres[best])) best = c;
      if (best !== label[i]) moved = true;
      label[i] = best;
    });
    const sizes = centres.map((_, c) => label.filter((l) => l === c).length);
    // Empty strands go; so do outliers, which fold into their nearest real strand.
    const keep = centres.map((_, c) => sizes[c] > (n < 8 ? 0 : 1));
    if (keep.some((x) => !x) && keep.some((x) => x)) {
      const map = new Int32Array(centres.length).fill(-1);
      let next = 0;
      keep.forEach((x, c) => x && (map[c] = next++));
      centres = centres.filter((_, c) => keep[c]);
      vs.forEach((v, i) => {
        if (map[label[i]] >= 0) label[i] = map[label[i]];
        else {
          let best = 0;
          for (let c = 1; c < centres.length; c++) if (dot(v, centres[c]) > dot(v, centres[best])) best = c;
          label[i] = best;
        }
      });
      moved = true;
    }
    centres = centres.map((_, c) => meanUnit(vs.filter((__, i) => label[i] === c)));
    if (!moved && iter > 0) break;
  }
  return centres.map((centre, c) => ({ centre, members: vs.flatMap((_, i) => (label[i] === c ? [i] : [])) }));
}

// The strands of a board whose clips may sit in frames: each frame with two
// or more clips is a strand of its own, since whoever made the board
// grouped them on purpose (the biggest six). Clips outside those frames
// make strands of their own by look when there are four or more of them,
// and otherwise join the frame they're nearest. Without frames, by look.
export function boardStrands(vs: Float32Array[], frames: readonly (string | null)[]): Strand[] {
  const groups = new Map<string, number[]>();
  frames.forEach((f, i) => f && (groups.get(f) ?? groups.set(f, []).get(f)!).push(i));
  const framed = [...groups.values()].filter((g) => g.length >= 2).sort((a, b) => b.length - a.length || a[0] - b[0]);
  if (!framed.length) return strandsOf(vs);
  const strands: Strand[] = framed.slice(0, MAX_STRANDS).map((members) => ({ centre: meanUnit(members.map((i) => vs[i])), members: [...members] }));
  const taken = new Set(strands.flatMap((st) => st.members));
  const loose = vs.map((_, i) => i).filter((i) => !taken.has(i));
  const join = (ids: number[]) => {
    for (const i of ids) strands[nearest(vs[i], strands)].members.push(i);
  };
  const room = MAX_STRANDS - strands.length;
  if (loose.length >= 4 && room > 0) {
    // Their own strands, the biggest that fit; the rest join the nearest.
    const own = strandsOf(loose.map((i) => vs[i]))
      .map((st) => st.members.map((j) => loose[j]))
      .sort((a, b) => b.length - a.length);
    const kept = own.slice(0, room);
    strands.push(...kept.map((members) => ({ centre: meanUnit(members.map((i) => vs[i])), members })));
    join(own.slice(room).flat());
  } else join(loose);
  for (const st of strands) st.members.sort((a, b) => a - b);
  return strands;
}

// One project page can hold hundreds of near-identical clips. Each clip
// after a page's first gives up SPREAD of its score per sibling ranked above
// it, so other projects get a look in; a strong page still leads. With a
// board, strands take turns the same way, a strand giving up less the more
// of the board it is.
const SPREAD = 0.3;
const STRAND_SPREAD = 0.06;
function spread(hits: number[], score: Float32Array, docs: Doc[], fit?: BoardFit | null): void {
  const seen = new Map<number, number>();
  const strandSeen = new Int32Array(MAX_STRANDS);
  const k = fit?.share.length ?? 0;
  const eff = new Float32Array(hits.length);
  hits.forEach((i, j) => {
    const r = seen.get(docs[i].page) ?? 0;
    seen.set(docs[i].page, r + 1);
    eff[j] = score[i] - SPREAD * r;
    if (fit && k > 1) {
      const c = fit.strand[i];
      eff[j] -= (STRAND_SPREAD * strandSeen[c]++) / (fit.share[c] * k);
    }
  });
  const order = hits.map((_, k) => k).sort((a, b) => eff[b] - eff[a] || a - b);
  const sorted = order.map((k) => hits[k]);
  hits.splice(0, hits.length, ...sorted);
}

function sortValues(key: FacetKey, entries: [string, number][]): [string, number][] {
  const fixed = fixedOrder(key);
  if (fixed) return entries.sort((a, b) => fixed.indexOf(a[0]) - fixed.indexOf(b[0]));
  if (key === 'year') return entries.sort((a, b) => Number(b[0]) - Number(a[0]));
  return entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
