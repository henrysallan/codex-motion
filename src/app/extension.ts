// The Chrome extension's way in. Its content script on this site
// (extension/app-bridge.js) asks who's signed in and where saves can go,
// and hands over each video it saves, which is added like a drop: proxies,
// upload and, from the capture in the file, enrichment. So the extension
// needs no sign-in of its own; this tab's session does the work.
//
// Messages go by window.postMessage between the content script and this
// page, both in this window; anything from another window (a frame) or
// origin is ignored.
//
//   → { source: 'motion-extension', id, type: 'hello' }
//   ← { source: 'motion-app', id, ok, signedIn, mode, user, admin, collections, today }
//     or, signed out, { ok, signedIn: false, loading } (loading: not known yet)
//   → { source: 'motion-extension', id, type: 'save', file, destination: 'today' | <collection id>, inFeed, capture? }
//   ← { source: 'motion-app', id, ok, collection: { id, name }, assetIds }   or   { ok: false, error }
//
// Saves go to today's collection in a "Saved" folder unless the extension
// names another of this person's collections. "inFeed" shares them to the
// Feed (the extension turns it on by default only for admins). "capture" is
// what the extension's picker read about the page; a file that carries its
// own (src/media/capture.ts) is enriched from that instead.

import { remoteEnabled } from '../config.ts';
import { refreshQuota, useQuota } from '../data/quota.ts';
import { authReady, getSession } from '../data/supabase.ts';
import { toCapture } from '../media/capture.ts';
import { setInFeed } from './enrich.ts';
import { ingestFiles } from './ingest.ts';
import { createCollection, createFolder, useStore } from './store.ts';

const VERSION = 1;
export const SAVED_FOLDER = 'Saved';

// Today's collection's name: "Oct 31, 2026".
export function dayName(d = new Date()): string {
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// Whether this tab holds someone's collections: signed in, or the app
// running local-only, where there's no account to sign in to.
function signedIn(): boolean {
  const s = useStore.getState();
  if (!s.loaded) return false;
  return remoteEnabled ? s.mode === 'remote' && !!getSession() : s.mode === 'local';
}

// Still reading the session or loading the library: not signed out yet.
function loading(): boolean {
  const loaded = useStore.getState().loaded;
  return remoteEnabled ? !authReady() || (!!getSession() && !loaded) : !loaded;
}

const mine = (o: { createdBy: string }) => o.createdBy === useStore.getState().user.id;

async function hello() {
  if (!signedIn()) return { signedIn: false, loading: loading() };
  if (remoteEnabled) await refreshQuota().catch(() => {});
  const s = useStore.getState();
  const collections = Object.values(s.collections)
    .filter(mine)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((c) => ({ id: c.id, name: c.name, folder: c.folderId ? (s.folders[c.folderId]?.name ?? null) : null }));
  return {
    signedIn: true,
    mode: s.mode,
    user: { id: s.user.id, name: s.user.name, avatarUrl: s.user.avatarUrl ?? null, color: s.user.color },
    // Admins have no upload limit (supabase/migrations/20261023235500_upload_quota.sql).
    admin: remoteEnabled && useQuota.getState().quota?.limit === null,
    collections,
    today: { folder: SAVED_FOLDER, name: dayName() },
  };
}

// Today's collection in the Saved folder, made when the first save of the day lands.
export function todayCollection(): string {
  const s = useStore.getState();
  const folder = Object.values(s.folders).find((f) => mine(f) && f.parentId === null && f.name === SAVED_FOLDER)?.id ?? createFolder(null, SAVED_FOLDER);
  const name = dayName();
  const existing = Object.values(useStore.getState().collections).find((c) => mine(c) && c.folderId === folder && c.name === name);
  return existing?.id ?? createCollection(name, folder);
}

async function save(msg: { file?: unknown; destination?: unknown; inFeed?: unknown; capture?: unknown }) {
  if (!signedIn()) throw new Error('Sign in to codex-motion to add saves to your collections');
  if (!(msg.file instanceof File) || !msg.file.size) throw new Error('No file came through');
  const target = typeof msg.destination === 'string' && msg.destination !== 'today' ? msg.destination : null;
  const collection = target ? useStore.getState().collections[target] : null;
  if (target && (!collection || !mine(collection))) throw new Error('That collection is gone, or isn’t yours');
  const id = target ?? todayCollection();
  const ids = await ingestFiles([msg.file], id, undefined, toCapture(msg.capture) ?? undefined);
  if (!ids.length) throw new Error('codex-motion turned it away; it says why in its tab');
  if (msg.inFeed === true) {
    const s = useStore.getState();
    for (const assetId of ids) {
      const a = s.assets[assetId];
      if (a?.origin === 'upload' && a.addedBy === s.user.id && !a.inFeed) void setInFeed(a, true);
    }
  }
  return { collection: { id, name: useStore.getState().collections[id]?.name ?? '' }, assetIds: ids };
}

export function installExtensionBridge(): void {
  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const msg = e.data as { source?: unknown; id?: unknown; type?: unknown; file?: unknown; destination?: unknown; inFeed?: unknown; capture?: unknown } | null;
    if (!msg || msg.source !== 'motion-extension' || typeof msg.id !== 'string') return;
    const reply = (body: object) => window.postMessage({ source: 'motion-app', id: msg.id, version: VERSION, ...body }, location.origin);
    const run = msg.type === 'hello' ? hello() : msg.type === 'save' ? save(msg) : Promise.reject(new Error(`Unknown request: ${String(msg.type)}`));
    run.then(
      (r) => reply({ ok: true, ...r }),
      (err: unknown) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
  });
}
