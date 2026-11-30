// Checks for the capture the Chrome extension writes into a saved video
// (src/media/capture.ts): what readCapture keeps of a comment tag, the
// source a dropped clip shows before it's enriched, the prompt
// api/enrich.ts builds from it, and the trip through a real file (the
// helper's ffmpeg write, mediabunny's read). Run with `npm test`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny';
import { describeCapture } from '../../api/enrich.ts';
import { CAPTURE_KEY, type Capture, captureSource, publishedOf, readCapture, toCapture } from '../../src/media/capture.ts';
import type { PageMeta } from '../scrape/types.ts';

const record = (patch: Record<string, unknown> = {}) => ({
  [CAPTURE_KEY]: 1,
  url: 'https://www.instagram.com/p/Cabc123/',
  page: { url: 'https://www.instagram.com/p/Cabc123/', title: 'Studio on Instagram', og: { site_name: 'Instagram', title: 'Studio on Instagram: "Wabi for Acme"' }, twitter: {}, meta: {}, jsonLd: [], text: '' },
  context: { text: 'studio · Follow', post: 'studio Wabi, a brand film for @acme. Direction: Ana Lima. Sound: Bo.' },
  embed: { id: 'Cabc123', title: 'Video by studio', description: 'Wabi, a brand film for @acme.', uploader: 'Studio', uploader_id: 'studio', channel: 'studio', timestamp: 1767225600, tags: ['motion'], view_count: 99 },
  slide: { index: 2, count: 3 },
  ...patch,
});

test('a comment tag is a capture only with the marker and a web link', () => {
  assert.ok(readCapture(JSON.stringify(record())));
  assert.equal(readCapture(JSON.stringify({ ...record(), [CAPTURE_KEY]: 2 })), null);
  assert.equal(readCapture(JSON.stringify({ url: 'https://x.example/' })), null);
  assert.equal(readCapture(JSON.stringify(record({ url: 'javascript:alert(1)' }))), null);
  assert.equal(readCapture('Encoded by Handbrake'), null);
  assert.equal(readCapture('{not json'), null);
  assert.equal(readCapture(undefined), null);
});

test('only known fields survive, as the right types and sizes', () => {
  const c = toCapture(record({
    extra: 'dropped',
    page: { url: 'ftp://nope', title: 7, og: { title: 'x'.repeat(5000), n: 3 }, text: 'y'.repeat(50_000), jsonLd: [{ big: 'z'.repeat(30_000) }] },
    context: { heading: ' Wabi ', link: { href: 'javascript:void(0)' }, bogus: true },
    media: { url: 'blob:https://x/1' },
    slide: { index: 5, count: 3 },
  }))!;
  assert.equal('extra' in c, false);
  assert.equal(c.page!.url, c.url, 'a bad page link falls back to the capture link');
  assert.equal(c.page!.title, undefined);
  assert.equal(c.page!.og.title.length, 2000);
  assert.equal('n' in c.page!.og, false);
  assert.equal(c.page!.text.length, 12_000);
  assert.deepEqual(c.page!.jsonLd, []);
  assert.deepEqual(c.context, { heading: 'Wabi' });
  assert.equal(c.media, undefined);
  assert.equal(c.slide, undefined);
  assert.equal('view_count' in c.embed!, false);
});

// The app keeps the capture it read (toCapture's answer) and sends that to
// /api/enrich, which reads it with toCapture again: it has to come through.
test('a capture the app kept reads the same on the server', () => {
  const kept = toCapture(record())!;
  assert.equal(kept[CAPTURE_KEY], 1);
  assert.deepEqual(toCapture(JSON.parse(JSON.stringify(kept))), kept);
  // A clip kept before captures carried their marker: the app stamps it on the way out.
  const { [CAPTURE_KEY]: _, ...unmarked } = kept;
  assert.equal(toCapture(unmarked), null);
  assert.deepEqual(toCapture({ ...unmarked, [CAPTURE_KEY]: 1 }), kept);
});

test('a dropped clip shows what its capture says', () => {
  const s = captureSource(toCapture(record())!, 'Studio - Cabc123 - 2 of 3');
  assert.equal(s.site, 'instagram.com');
  assert.equal(s.siteName, undefined, "a platform isn't the maker");
  assert.equal(s.title, 'Studio on Instagram: "Wabi for Acme"', "'Video by …' isn't a title");
  assert.equal(s.description, 'Wabi, a brand film for @acme.');
  assert.deepEqual(s.creator, { name: 'Studio', handle: 'studio' });
  assert.equal(s.published, '2026-01-01');
  assert.deepEqual(s.tags, ['motion']);

  const studio = captureSource(toCapture({ [CAPTURE_KEY]: 1, url: 'https://www.koto.com/work/wabi', page: { url: 'https://www.koto.com/work/wabi', title: 'Wabi — Koto', og: { site_name: 'Koto' }, meta: { 'article:published_time': '2025-05-04T10:00:00Z' } }, context: { heading: 'Wabi_final_v3' } })!, 'clip');
  assert.equal(studio.site, 'koto.com');
  assert.equal(studio.siteName, 'Koto');
  assert.equal(studio.title, 'Wabi — Koto', 'a file name in the card is skipped');
  assert.equal(studio.published, '2025-05-04');
  assert.equal(publishedOf({ [CAPTURE_KEY]: 1, url: 'https://x.example/', embed: { upload_date: '20240229' } }), '2024-02-29');

  // Instagram's uploader_id is a number; YouTube's is the @handle.
  assert.deepEqual(captureSource({ [CAPTURE_KEY]: 1, url: 'https://www.instagram.com/p/C1/', embed: { uploader: 'Ana Lima', uploader_id: '1234567', channel: 'ana.lima' } }, 'x').creator, { name: 'Ana Lima', handle: 'ana.lima' });
  assert.deepEqual(captureSource({ [CAPTURE_KEY]: 1, url: 'https://www.youtube.com/watch?v=1', embed: { uploader: 'Buck', uploader_id: '@buck', channel: 'Buck Design', channel_url: 'https://www.youtube.com/@buck' } }, 'x').creator, { name: 'Buck', handle: 'buck', url: 'https://www.youtube.com/@buck' });
});

test('the enrich prompt has the post, the player and the slide', () => {
  const c = toCapture(record())!;
  const meta: PageMeta = { ...c.page!, status: 200 };
  const prompt = describeCapture(c, meta);
  assert.match(prompt, /^URL: https:\/\/www\.instagram\.com\/p\/Cabc123\//);
  assert.match(prompt, /nearby text "studio · Follow"/);
  assert.match(prompt, /player title "Video by studio"/);
  assert.match(prompt, /Post text: studio Wabi, a brand film for @acme\. Direction: Ana Lima\./);
  assert.match(prompt, /Player description: Wabi, a brand film/);
  assert.match(prompt, /Posted by: Studio \(@studio\)\n/);
  assert.match(prompt, /slide 2 of 3/);
});

// The helper (Python) writes the tag with ffmpeg; the app reads it with
// mediabunny. Skipped where either tool is missing.
const ffmpeg = process.env.FFMPEG ?? 'ffmpeg';
const has = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const tools = !has(ffmpeg, ['-version']) || !has('python3', ['--version']);
const HOST = path.join(import.meta.dirname, '../../extension/host/motion_host.py');

// Runs Python with the helper loaded as `host`, and the test clip's path,
// the capture and an empty list of what the helper sent in scope.
function withHost(file: string, capture: unknown, code: string): string {
  // -B: no __pycache__ beside the helper.
  return execFileSync('python3', ['-I', '-B', '-c', [
    'import importlib.util, json, os, sys',
    'spec = importlib.util.spec_from_file_location("host", sys.argv[1]); host = importlib.util.module_from_spec(spec); spec.loader.exec_module(host)',
    'file, capture, sent = sys.argv[2], json.loads(sys.argv[3]), []',
    'host.send = sent.append',
    code,
  ].join('\n'), HOST, file, JSON.stringify(capture)], { env: { ...process.env, PATH: `${path.dirname(ffmpeg)}:${process.env.PATH}` }, maxBuffer: 64 << 20 }).toString().trim();
}

async function captureIn(file: string): Promise<Capture | null> {
  const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(file) });
  try {
    return readCapture((await input.getMetadataTags()).comment);
  } finally {
    input.dispose();
  }
}

function clip(dir: string): string {
  const file = path.join(dir, 'clip.mp4');
  execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  return file;
}

test('a capture survives the trip through a file', { skip: tools }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  try {
    const file = clip(dir);
    const sent: Capture & Record<string, unknown> = { ...record(), page: { ...record().page, text: 'Wabi — “quoted” and ünïcödé' } } as never;
    assert.equal(withHost(file, sent, 'print(host.write_capture(file, capture) or "")'), '');
    const c = await captureIn(file);
    assert.ok(c, 'the file carries a capture');
    assert.deepEqual(c, toCapture(sent));
    assert.equal(c.page!.text, 'Wabi — “quoted” and ünïcödé');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A file Chrome saved: macOS lets the helper read it and make new files
// beside it, not change it. So Chrome saves into incoming/, "tag" writes a
// tagged copy into the helper's work folder and publishes that under the
// clean name with ffmpeg, and the extension has Chrome remove its copy.
test('a file Chrome saved is published tagged beside incoming/, with a work copy for codex-motion', { skip: tools }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  try {
    const saves = path.join(dir, 'motion.isthishenry');
    const incoming = path.join(saves, 'incoming');
    fs.mkdirSync(incoming, { recursive: true });
    const chrome = path.join(incoming, 'clip.mp4');
    fs.renameSync(clip(dir), chrome);
    const work = path.join(dir, 'work');
    const tag = (extra: string) => JSON.parse(withHost(chrome, record(), [
      `host.WORK_DIR = ${JSON.stringify(work)}`,
      extra,
      `host.cmd_tag({"file": file, "dest": ${JSON.stringify(path.join(saves, 'clip.mp4'))}, "capture": capture})`,
      'print(json.dumps(sent[-1]))',
    ].join('\n')));
    const first = tag('');
    assert.equal(first.ok, true);
    assert.equal(first.tagged, true);
    assert.equal(first.file, path.join(saves, 'clip.mp4'));
    assert.ok(first.copy.startsWith(work + path.sep), 'the copy for codex-motion is in the work folder');
    assert.deepEqual(await captureIn(first.file), toCapture(record()));
    assert.deepEqual(await captureIn(first.copy), toCapture(record()));
    assert.ok(fs.existsSync(chrome), "Chrome's file is Chrome's to remove");

    // The clean name is taken: the next one goes beside it.
    const second = tag('');
    assert.equal(second.file, path.join(saves, 'clip (2).mp4'));

    // No page details to write (the capture too large): published as it was.
    const plain = tag('host.CAPTURE_MAX = 10');
    assert.equal(plain.ok, true);
    assert.equal(plain.tagged, false);
    assert.equal(await captureIn(plain.file), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A yt-dlp save is put together in the work folder (downloaded, converted,
// tagged) and published to Downloads by ffmpeg; the work copy stays for
// codex-motion until "forget".
test('a save is published from the work folder, and forgotten only there', { skip: tools }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  try {
    const saves = path.join(dir, 'motion.isthishenry');
    fs.mkdirSync(saves);
    const work = path.join(dir, 'work');
    const outside = path.join(dir, 'keep.mp4');
    fs.writeFileSync(outside, 'x');
    const out = JSON.parse(withHost(clip(dir), record(), [
      `host.WORK_DIR = ${JSON.stringify(work)}`,
      'job = host.work_dir()',
      'src = os.path.join(job, "Wabi.mp4")',
      'os.replace(file, src)',
      `host.finish({"capture": capture}, [src], ${JSON.stringify(saves)}, extras=[{"embed": {"uploader": "Studio"}}])`,
      'done = sent[-1]',
      `host.cmd_forget({"file": ${JSON.stringify(outside)}})`,
      'outside = sent[-1]',
      'host.cmd_forget({"file": done["copies"][0]})',
      'print(json.dumps({"done": done, "outside": outside, "left": os.listdir(host.WORK_DIR)}))',
    ].join('\n')));
    assert.equal(out.done.ok, true);
    assert.deepEqual(out.done.files, [path.join(saves, 'Wabi.mp4')]);
    assert.deepEqual(out.done.kept, []);
    assert.equal((await captureIn(out.done.files[0]))?.embed?.uploader, 'Studio');
    assert.equal(out.outside.ok, false, 'forget only touches the work folder');
    assert.ok(fs.existsSync(outside));
    assert.deepEqual(out.left, [], 'forgetting the copy clears its folder');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Signed in, the extension reads each save back through the helper to hand
// it to codex-motion: base64 chunks that reassemble to the file, and only
// from the helper's work folder.
test('the helper reads a save back in chunks, only from its work folder', { skip: !has('python3', ['--version']) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
  try {
    const work = path.join(dir, 'work');
    fs.mkdirSync(path.join(work, 'save-1'), { recursive: true });
    const file = path.join(work, 'save-1', 'clip.mp4');
    const bytes = Buffer.from(Array.from({ length: 1_300_000 }, (_, i) => (i * 7) % 256));
    fs.writeFileSync(file, bytes);
    const downloads = path.join(dir, 'motion.isthishenry');
    fs.mkdirSync(downloads);
    fs.writeFileSync(path.join(downloads, 'saved.mp4'), 'x');
    const out = JSON.parse(withHost(file, null, [
      `host.WORK_DIR = ${JSON.stringify(work)}`,
      'chunks, offset = [], 0',
      'while True:',
      '    host.cmd_read({"file": file, "offset": offset, "size": host.READ_MAX})',
      '    m = sent[-1]',
      '    chunks.append(m)',
      '    offset += m["bytes"]',
      '    if m["eof"]: break',
      `host.cmd_read({"file": ${JSON.stringify(path.join(downloads, 'saved.mp4'))}})`,
      'downloads = sent[-1]',
      `host.cmd_read({"file": ${JSON.stringify(path.join(work, '..', 'motion.isthishenry', 'saved.mp4'))}})`,
      'dotdot = sent[-1]',
      'host.cmd_read({"file": file, "size": 10 ** 9})',
      'huge = sent[-1]',
      'print(json.dumps({"chunks": chunks, "downloads": downloads, "dotdot": dotdot, "huge": huge}))',
    ].join('\n')));
    assert.equal(out.chunks.length, 3);
    assert.ok(out.chunks.every((c: { data: string }) => c.data.length < 1_000_000), 'each chunk fits a native message');
    assert.deepEqual(Buffer.concat(out.chunks.map((c: { data: string }) => Buffer.from(c.data, 'base64'))), bytes);
    assert.equal(out.chunks[0].size, bytes.length);
    for (const refused of [out.downloads, out.dotdot, out.huge]) assert.equal(refused.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
