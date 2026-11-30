// Saves clips' video files to the computer, from the right-click menus in
// the Feed and on a canvas. Each clip saves its best file: the original
// when there is one (an upload's own file), else the sharpest proxy (L2,
// then L1; library clips have only proxies, without sound). A copy this
// device already has is read from OPFS; anything else is fetched.

import type { AssetRecord } from '../data/model.ts';
import { mediaUrl } from '../data/media.ts';
import { localFile } from '../engine/storage.ts';
import type { VideoRendition } from '../media/library.ts';
import { plural } from './format.ts';
import { useStore } from './store.ts';
import { toast } from './toasts.tsx';

function bestFile(a: AssetRecord): VideoRendition | null {
  for (const r of [a.original, a.l2, a.l1]) if (r?.url) return r;
  return null;
}

const EXT: Record<string, string> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'image/gif': 'gif', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// The clip's title as a filename, with the file's own extension.
function fileName(a: AssetRecord, url: string, blob: Blob): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(new URL(url, location.href).pathname)?.[1] ?? EXT[blob.type] ?? 'mp4';
  const title = (a.sourceTitle ?? a.name)
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${title || a.id}.${ext.toLowerCase()}`;
}

async function fetchFile(r: VideoRendition): Promise<{ url: string; blob: Blob }> {
  const url = mediaUrl(r.url);
  const local = await localFile(url);
  if (local) return { url, blob: local };
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { url, blob: await res.blob() };
}

function save(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // The browser has the file once the download starts; give it time to.
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

// Saves each clip's file, one after another (the browser asks once
// before letting a page save several).
export async function downloadClips(assetIds: string[]): Promise<void> {
  const { assets } = useStore.getState();
  const clips = [...new Set(assetIds)].flatMap((id) => {
    const a = assets[id];
    const r = a && bestFile(a);
    return a && r ? [{ a, r }] : [];
  });
  if (clips.length === 0) {
    toast('Nothing to download yet');
    return;
  }
  const one = clips.length === 1;
  toast(one ? `Downloading “${clips[0].a.sourceTitle ?? clips[0].a.name}”…` : `Downloading ${plural(clips.length, 'clip')}…`);
  let failed = 0;
  let lastError = '';
  for (const { a, r } of clips) {
    try {
      const { url, blob } = await fetchFile(r);
      save(blob, fileName(a, url, blob));
    } catch (e) {
      failed++;
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  if (failed) toast(one ? `Couldn’t download it: ${lastError}` : `Couldn’t download ${failed} of ${plural(clips.length, 'clip')}: ${lastError}`);
}
