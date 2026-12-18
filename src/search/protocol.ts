// Messages between the app and the search worker.

import type { BoardItem, ClipInfo, PoolItem, SearchQuery, SearchResult } from './engine.ts';

export interface IndexInfo {
  // Clips the bundle covers; 0 when there is no bundle (name search only).
  count: number;
  built: string | null;
  // Text queries must embed with this model to be compared.
  model: string | null;
  dims: number;
}

export type ToSearch =
  // Where the bundle lives: a manifest URL and the base its keys resolve against.
  | { type: 'init'; manifest: string; base: string }
  | { type: 'pool'; items: PoolItem[] }
  // vector: the embedded text; undefined while it's on its way, null when
  // there is none. exclude: ids to leave out (null: none); sent only when
  // it changes.
  // partial: the vector stands in for some of the query's text, the rest
  // still embedding. board: the clips on query.board, when it has one.
  | { type: 'query'; seq: number; query: SearchQuery; vector: Float32Array | null | undefined; partial?: boolean; exclude?: string[] | null; board?: BoardItem[] | null }
  // Metadata for the Feed's database view; answered once the bundle loads.
  | { type: 'describe'; ids: string[] };

export type FromSearch =
  | { type: 'ready'; info: IndexInfo }
  | { type: 'error'; message: string }
  | { type: 'result'; seq: number; result: SearchResult }
  // In `ids` order; null for clips nothing describes.
  | { type: 'described'; ids: string[]; infos: (ClipInfo | null)[] };
