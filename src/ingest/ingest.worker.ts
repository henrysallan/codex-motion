// In-browser ingest (spec: "Pipeline per clip"). For each dropped file:
//
//   1. probe and content-hash it, and report back so the main thread can
//      place it (or link to an existing copy) straight away;
//   2. on "build": write the original to OPFS first, so an interrupted
//      or failed build can start again from it;
//   3. decode once, feeding every frame to the L1 and L2 encoders (H.264,
//      1 s keyframes, through mediabunny) and the L0 sprite sampler;
//   4. write L0, L1 and L2 to OPFS and report their paths.
//
// The proxies are constant-quality where the encoder can do it. Only the
// hardware H.264 encoder can, and Chrome doesn't always get it: then its
// software encoder turns the settings down ("Unsupported configuration
// parameters."), though isConfigSupported said yes. A build whose encoder
// gives up goes again at a set bitrate, which either encoder takes.
//
// Videos go through mediabunny; GIFs and stills through ImageDecoder, as
// clips (a still is a one-frame, one-second loop).

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  canEncodeVideo,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  type QualityLevel,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
} from 'mediabunny';
import { bc1ByteLength, encodeBC1 } from '../media/bc1.ts';
import { readCapture } from '../media/capture.ts';
import { L0_MAX_FRAMES, spriteFrameSize, writeL0Header } from '../media/l0format.ts';
import type { SpriteRendition, VideoRendition } from '../media/library.ts';
import type { FromIngest, ProbeResult, ToIngest } from './protocol.ts';

const post = (msg: FromIngest) => (self as unknown as { postMessage(m: FromIngest): void }).postMessage(msg);

interface Job {
  file: File;
  meta: ProbeResult;
}

const jobs = new Map<number, Job>();
const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

// ---- OPFS ----------------------------------------------------------------------

async function fileHandle(path: string, create: boolean): Promise<FileSystemFileHandle> {
  const parts = path.split('/');
  let dir = await navigator.storage.getDirectory();
  for (const name of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create });
  return dir.getFileHandle(parts[parts.length - 1], { create });
}

async function writeFile(path: string, data: Blob | BufferSource): Promise<void> {
  const writable = await (await fileHandle(path, true)).createWritable();
  if (data instanceof Blob) await data.stream().pipeTo(writable);
  else {
    await writable.write(data);
    await writable.close();
  }
}

// ---- probe ---------------------------------------------------------------------

const isImage = (f: File) => f.type.startsWith('image/');

async function hash(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function probe(file: File): Promise<ProbeResult> {
  if (isImage(file)) {
    const dec = new ImageDecoder({ data: file.stream(), type: file.type });
    try {
      await dec.tracks.ready;
      const { image } = await dec.decode({ frameIndex: 0 });
      const meta = { kind: 'image' as const, width: image.displayWidth, height: image.displayHeight, duration: 1, fps: 1 };
      image.close();
      return meta;
    } finally {
      dec.close();
    }
  }
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('no video track');
    const [end, start, stats, tags] = await Promise.all([
      track.computeDuration(),
      track.getFirstTimestamp(),
      track.computePacketStats(120),
      // A file without tags, or with ones mediabunny can't read, is just a file.
      input.getMetadataTags().catch(() => null),
    ]);
    const capture = readCapture(tags?.comment);
    return { kind: 'video', width: track.displayWidth, height: track.displayHeight, duration: end - start, fps: stats.averagePacketRate, ...(capture ? { capture } : {}) };
  } finally {
    input.dispose();
  }
}

// ---- outputs -------------------------------------------------------------------

interface Proxy {
  output: Output<Mp4OutputFormat, BufferTarget>;
  source: VideoSampleSource;
  width: number;
  height: number;
}

// An encoder giving up, as opposed to the file not decoding: worth another go.
class EncoderFailed extends Error {}

async function encoding<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    throw new EncoderFailed(e instanceof Error ? e.message : String(e), { cause: e });
  }
}

// `bitrate`: a set bitrate for `level` even where constant quality is on offer.
async function proxy(meta: ProbeResult, height: number, level: QualityLevel, bitrate: boolean): Promise<Proxy> {
  const h = even(height);
  const w = even((h * meta.width) / meta.height);
  const codec = (await canEncodeVideo('avc', { width: w, height: h })) ? 'avc' : 'vp9';
  const source = new VideoSampleSource({
    codec,
    quality: new Quality({ quality: level, preferBitrate: bitrate }),
    keyFrameInterval: 1,
    sizeChangeBehavior: 'passThrough',
    transform: { width: w, height: h, fit: 'fill' },
  });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  output.addVideoTrack(source, { frameRate: Math.min(60, Math.max(1, Math.round(meta.fps))) });
  await output.start();
  return { output, source, width: w, height: h };
}

async function finishProxy(p: Proxy, path: string): Promise<VideoRendition> {
  p.source.close();
  await encoding(p.output.finalize());
  const bytes = p.output.target.buffer!;
  await writeFile(path, bytes);
  // URLs are storage keys; the same path in OPFS and in cloud storage.
  return { url: path, width: p.width, height: p.height, bytes: bytes.byteLength };
}

// Samples `count` frames evenly over the clip into a BC1 sprite.
class SpriteBuilder {
  private readonly fw: number;
  private readonly fh: number;
  private readonly count: number;
  private readonly duration: number;
  private readonly ctx: OffscreenCanvasRenderingContext2D;
  private readonly blocks: Uint8Array<ArrayBuffer>;
  private next = 0;

  constructor(width: number, height: number, duration: number, count: number) {
    const size = spriteFrameSize(width, height);
    this.fw = size.width;
    this.fh = size.height;
    this.count = Math.max(1, count);
    this.duration = duration;
    this.ctx = new OffscreenCanvas(this.fw, this.fh).getContext('2d', { willReadFrequently: true })!;
    this.blocks = new Uint8Array(this.count * bc1ByteLength(this.fw, this.fh));
  }

  // Captures `frame` for every sample point it covers ([t, t + dur) in s).
  consider(frame: VideoFrame | VideoSample, t: number, dur: number): void {
    while (this.next < this.count && t + dur > ((this.next + 0.5) * this.duration) / this.count) {
      if (frame instanceof VideoSample) frame.draw(this.ctx, 0, 0, this.fw, this.fh);
      else this.ctx.drawImage(frame, 0, 0, this.fw, this.fh);
      this.capture(this.next++);
    }
  }

  private capture(i: number): void {
    const px = this.ctx.getImageData(0, 0, this.fw, this.fh).data;
    const size = bc1ByteLength(this.fw, this.fh);
    encodeBC1(new Uint8Array(px.buffer, px.byteOffset, px.byteLength), this.fw, this.fh, this.blocks.subarray(i * size, (i + 1) * size));
  }

  async finish(path: string): Promise<SpriteRendition> {
    // Short or irregular clips may leave sample points uncovered: repeat
    // the last captured frame.
    if (this.next === 0) this.capture(this.next++);
    while (this.next < this.count) this.capture(this.next++);
    const compressed = await new Response(new Blob([this.blocks]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer();
    const header = writeL0Header({ format: 'bc1', compressed: true, frameWidth: this.fw, frameHeight: this.fh, frameCount: this.count });
    const data = new Uint8Array(header.length + compressed.byteLength);
    data.set(header);
    data.set(new Uint8Array(compressed), header.length);
    await writeFile(path, data);
    return { url: path, format: 'bc1', frameWidth: this.fw, frameHeight: this.fh, frameCount: this.count, bytes: data.byteLength };
  }
}

// ---- build ---------------------------------------------------------------------

interface Built {
  duration: number;
  l0: SpriteRendition;
  l1: VideoRendition;
  l2: VideoRendition | null;
}

type Add = (sample: VideoSample) => Promise<void>;

async function decodeImage(jobId: number, { file, meta }: Job, add: Add): Promise<{ sprite: SpriteBuilder; duration: number }> {
  // Durations first (needed to place sprite samples), then encode.
  const decoded: { image: VideoFrame; t: number; d: number }[] = [];
  try {
    const dec = new ImageDecoder({ data: file.stream(), type: file.type });
    let duration = 0;
    try {
      await dec.tracks.ready;
      await dec.completed;
      const frames = dec.tracks.selectedTrack?.frameCount ?? 1;
      for (let i = 0; i < frames; i++) {
        const { image } = await dec.decode({ frameIndex: i });
        const d = frames === 1 ? 1 : Math.max(0.02, (image.duration ?? 100_000) / 1e6);
        decoded.push({ image, t: duration, d });
        duration += d;
      }
    } finally {
      dec.close();
    }
    const sprite = new SpriteBuilder(meta.width, meta.height, duration, Math.min(L0_MAX_FRAMES, decoded.length));
    for (let i = 0; i < decoded.length; i++) {
      const { image, t, d } = decoded[i];
      const sample = new VideoSample(image, { timestamp: t, duration: d });
      try {
        await add(sample);
        sprite.consider(image, t, d);
      } finally {
        sample.close();
        image.close();
      }
      post({ type: 'progress', jobId, progress: (i + 1) / decoded.length });
    }
    return { sprite, duration };
  } finally {
    for (const { image } of decoded) image.close();
  }
}

async function decodeVideo(jobId: number, { file, meta }: Job, add: Add): Promise<{ sprite: SpriteBuilder; duration: number }> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const track = (await input.getPrimaryVideoTrack())!;
    const start = await track.getFirstTimestamp();
    const total = Math.max(1, Math.round(meta.duration * meta.fps));
    const sprite = new SpriteBuilder(meta.width, meta.height, meta.duration, Math.min(L0_MAX_FRAMES, total));
    let n = 0;
    for await (const sample of new VideoSampleSink(track).samples()) {
      try {
        const t = sample.timestamp - start;
        sample.setTimestamp(t);
        await add(sample);
        sprite.consider(sample, t, sample.duration || 1 / meta.fps);
      } finally {
        sample.close();
      }
      if (++n % 15 === 0) post({ type: 'progress', jobId, progress: Math.min(0.99, n / total) });
    }
    return { sprite, duration: meta.duration };
  } finally {
    input.dispose();
  }
}

// Decodes the clip once, feeding every frame to the proxy encoders and the
// sprite sampler, and writes them into `dir`. `bitrate`: see proxy().
async function encode(jobId: number, dir: string, job: Job, bitrate: boolean): Promise<Built> {
  const { meta } = job;
  const outputs: Proxy[] = [];
  try {
    outputs.push(await encoding(proxy(meta, Math.min(480, meta.height), 'medium', bitrate)));
    if (meta.height >= 600) outputs.push(await encoding(proxy(meta, Math.min(1080, meta.height), 'high', bitrate)));
    const add = async (sample: VideoSample) => {
      for (const o of outputs) await encoding(o.source.add(sample));
    };
    const { sprite, duration } = meta.kind === 'image' ? await decodeImage(jobId, job, add) : await decodeVideo(jobId, job, add);
    // Smallest first, as it would sync.
    const l0 = await sprite.finish(`${dir}/l0.trl0`);
    const l1 = await finishProxy(outputs[0], `${dir}/l1.mp4`);
    const l2 = outputs[1] ? await finishProxy(outputs[1], `${dir}/l2.mp4`) : null;
    return { duration, l0, l1, l2 };
  } catch (e) {
    // Let go of the encoders before anything goes again.
    for (const o of outputs) await o.output.cancel().catch(() => {});
    throw e;
  }
}

// `resumed`: `job.file` is the original saved last time. Saving it again
// would change the file under its own reads.
async function build(jobId: number, id: string, job: Job, resumed = false): Promise<void> {
  const dir = `media/${id}`;
  if (!resumed) {
    const ext = (job.file.name.match(/\.(\w+)$/)?.[1] ?? 'bin').toLowerCase();
    const originalPath = `${dir}/original.${ext}`;
    await writeFile(originalPath, job.file);
    post({ type: 'original', jobId, url: originalPath, bytes: job.file.size });
  }
  let built: Built;
  try {
    built = await encode(jobId, dir, job, false);
  } catch (e) {
    if (!(e instanceof EncoderFailed)) throw e;
    console.warn(`ingest ${id}: the encoder gave up (${e.message}); going again at a set bitrate`);
    built = await encode(jobId, dir, job, true);
  }
  post({ type: 'done', jobId, ...built });
}

self.onmessage = async (e: MessageEvent<ToIngest>) => {
  const msg = e.data;
  try {
    if (msg.type === 'probe') {
      const meta = await probe(msg.file);
      const id = await hash(msg.file);
      jobs.set(msg.jobId, { file: msg.file, meta });
      post({ type: 'identified', jobId: msg.jobId, id, meta });
    } else if (msg.type === 'build') {
      const job = jobs.get(msg.jobId);
      if (!job) return;
      jobs.delete(msg.jobId);
      await build(msg.jobId, msg.id, job);
    } else if (msg.type === 'resume') {
      const file = await (await fileHandle(msg.path, false)).getFile();
      const named = new File([file], msg.name, { type: msg.mime });
      const meta = await probe(named);
      await build(msg.jobId, msg.id, { file: named, meta }, true);
    } else if (msg.type === 'cancel') {
      jobs.delete(msg.jobId);
    }
  } catch (err) {
    post({ type: 'error', jobId: msg.jobId, message: err instanceof Error ? err.message : String(err) });
  }
};
