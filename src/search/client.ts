// Main-thread side of search: runs the search worker, embeds query text
// through the embed endpoint, and keeps the latest result in a small store.
//
// Text results come back on every keystroke. The visual half needs the
// query embedded, which takes a round trip: each pill embeds on its own
// (at once), the words being typed once typing pauses, and the result is
// re-run as vectors land. Vectors are cached per text, and the endpoint's
// responses cache in the browser and CDN for good.

import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { config } from '../config.ts';
import { type BoardItem, type ClipInfo, embeddingText, type PoolItem, type SearchQuery, type SearchResult } from './engine.ts';
import type { FromSearch, IndexInfo, ToSearch } from './protocol.ts';

interface SearchState {
  info: IndexInfo | null;
  error: string | null;
  result: SearchResult | null;
}

export const useSearch = create<SearchState>(() => ({ info: null, error: null, result: null }));

let worker: Worker | null = null;
let seq = 0;
let shown = 0;

function searchWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./search.worker.ts', import.meta.url), { type: 'module', name: 'search' });
  worker.onmessage = (e: MessageEvent<FromSearch>) => {
    const msg = e.data;
    if (msg.type === 'ready') useSearch.setState({ info: msg.info });
    else if (msg.type === 'error') {
      console.warn(`search: ${msg.message}`);
      useSearch.setState({ error: msg.message });
    } else if (msg.type === 'result') {
      if (msg.seq < shown) return;
      shown = msg.seq;
      useSearch.setState({ result: msg.result });
    } else if (msg.type === 'described') {
      msg.ids.forEach((id, i) => infos.set(id, msg.infos[i]));
      useClipInfo.setState((s) => ({ version: s.version + 1 }));
    }
  };
  // Signed in: the bundle sits beside the media in R2. Local: public/media.
  const base = config.mediaUrl ? `${config.mediaUrl}/` : document.baseURI;
  send({ type: 'init', manifest: new URL('media/search/manifest.json', base).href, base });
  return worker;
}

const send = (msg: ToSearch) => searchWorker().postMessage(msg);

// ---- clip metadata ------------------------------------------------------------------
// For the Feed's database view, asked for as rows come into view. A new pool
// (an upload's doc may have changed) asks again, keeping what's shown meanwhile.

const infos = new Map<string, ClipInfo | null>();
const asked = new Map<string, number>();
let poolGen = 0;

export const useClipInfo = create<{ version: number }>(() => ({ version: 0 }));

// undefined: not here yet; null: nothing describes it.
export const clipInfo = (id: string) => infos.get(id);

export function describeClips(ids: string[]): void {
  const need = ids.filter((id) => asked.get(id) !== poolGen);
  if (!need.length) return;
  for (const id of need) asked.set(id, poolGen);
  send({ type: 'describe', ids: need });
}

// ---- query embeddings ---------------------------------------------------------------

const vectors = new Map<string, Float32Array | null>();
// After a failure, skip the endpoint for a while instead of hammering it.
let downUntil = 0;

async function embed(text: string, model: string, signal: AbortSignal): Promise<Float32Array | null> {
  if (!config.embedUrl || Date.now() < downUntil) return null;
  try {
    const res = await fetch(`${config.embedUrl}?q=${encodeURIComponent(text)}`, { signal });
    if (!res.ok) throw new Error(`embed: HTTP ${res.status}`);
    // A vector from another model would compare against nothing.
    if (res.headers.get('X-Embed-Model') !== model) throw new Error(`embed: model ${res.headers.get('X-Embed-Model')} != index ${model}`);
    return new Float32Array(await res.arrayBuffer());
  } catch (e) {
    if (signal.aborted) throw e;
    console.warn((e as Error).message);
    downUntil = Date.now() + 60_000;
    return null;
  }
}

// Once per page, as soon as the index says visual search is on: start the
// embed function's model loading before anyone has typed.
let warmed = false;
function warm(): void {
  if (warmed || !config.embedUrl) return;
  warmed = true;
  fetch(`${config.embedUrl}?warm=1`, { cache: 'no-store' }).catch(() => {});
}

// ---- hook -------------------------------------------------------------------------------

const EMBED_DELAY = 300;

const canEmbed = () => !!config.embedUrl && Date.now() >= downUntil;

// What a query embeds: each pill on its own, so a committed pill keeps the
// vector it had while typed and adding one costs no round trip, then the
// words still being typed.
function pieces(q: SearchQuery): { text: string; typed: boolean }[] {
  const out = new Map<string, boolean>();
  for (const p of q.pills ?? []) {
    const t = p.neg ? '' : embeddingText(p.text);
    if (t && !out.has(t)) out.set(t, false);
  }
  const t = embeddingText(q.text);
  if (t && !out.has(t)) out.set(t, true);
  return [...out].map(([text, typed]) => ({ text, typed }));
}

// The pieces' vectors as one: their mean, renormalised. undefined while
// none has come; null when none can. `partial`: more are on their way.
function combined(texts: string[]): { vector: Float32Array | null | undefined; partial: boolean } {
  const got = texts.map((t) => vectors.get(t)).filter((v): v is Float32Array => !!v);
  const waiting = canEmbed() && texts.some((t) => !vectors.has(t));
  if (!got.length) return { vector: waiting ? undefined : null, partial: false };
  if (got.length === 1) return { vector: got[0], partial: waiting };
  const mean = new Float32Array(got[0].length);
  for (const v of got) for (let k = 0; k < mean.length; k++) mean[k] += v[k];
  let norm = 0;
  for (const x of mean) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let k = 0; k < mean.length; k++) mean[k] /= norm;
  return { vector: mean, partial: waiting };
}

// Keeps the worker's pool and query in step with the Feed. `exclude` and
// `board` (the clips on query.board) are compared by identity, so pass
// memoised arrays.
export function useFeedSearch(pool: PoolItem[], query: SearchQuery, exclude: string[] | null, board: BoardItem[] | null = null): void {
  const info = useSearch((s) => s.info);
  const sentExclude = useRef<string[] | null | undefined>(undefined);
  // Embeddings on their way, by text.
  const inflight = useRef(new Map<string, { abort: AbortController; timer: number; typed: boolean }>());
  const latest = useRef(query);
  latest.current = query;
  const latestBoard = useRef(board);
  latestBoard.current = board;
  const model = info?.model ?? null;

  useEffect(() => {
    if (model) warm();
  }, [model]);

  useEffect(() => {
    send({ type: 'pool', items: pool });
    poolGen++;
  }, [pool]);

  useEffect(() => {
    const changed = sentExclude.current !== exclude;
    sentExclude.current = exclude;
    const want = model ? pieces(query) : [];
    const post = (q: SearchQuery, withExclude: boolean) => {
      const texts = model ? pieces(q).map((p) => p.text) : [];
      const { vector, partial } = texts.length ? combined(texts) : { vector: null, partial: false };
      send({ type: 'query', seq: ++seq, query: q, vector, board: latestBoard.current, ...(partial ? { partial } : {}), ...(withExclude ? { exclude } : {}) });
    };
    post(query, changed);
    if (!model || !canEmbed()) return;

    // Typed words the query has moved past aren't worth waiting for.
    for (const [text, f] of inflight.current)
      if (f.typed && !want.some((p) => p.text === text)) {
        clearTimeout(f.timer);
        f.abort.abort();
        inflight.current.delete(text);
      }
    for (const { text, typed } of want) {
      if (vectors.has(text) || inflight.current.has(text)) continue;
      const abort = new AbortController();
      const timer = window.setTimeout(
        () =>
          embed(text, model, abort.signal).then(
            (v) => {
              vectors.set(text, v);
              inflight.current.delete(text);
              // The query may have moved on (a filter, more typing) meanwhile.
              const now = latest.current;
              if (pieces(now).some((p) => p.text === text)) post(now, false);
            },
            () => {},
          ),
        typed ? EMBED_DELAY : 0,
      );
      inflight.current.set(text, { abort, timer, typed });
    }
  }, [query, exclude, board, model]);
}
