// Whitening for board search. The library's clips share a look (and a few
// generic clips sit near everything), so a board's plain mean vector mostly
// finds clips that look like the library. Measured from the library's mean
// and through P = (Σ + λI)⁻¹, where Σ is the library's covariance, a board's
// direction weighs how it differs from the library against how much the
// library varies that way anyway (linear discriminant analysis, with a ridge
// λ = RIDGE × the mean variance per dimension).
//
// Offline on the production index (scripts/board-eval.ts, three seeds of 36
// boards), whitened boards find about 15% more clips sharing their theme in
// their top 50 than boards measured from the library's mean alone, and 40%
// more of a studio's other work. RIDGE = 3 was the best of 0.05 to 6.
//
// Built with the search index (scripts/search-index.ts, or added to a live
// index by scripts/search-whiten.ts) into <hash>.lda beside the vectors:
// Float32 ridge, mean[dims], then P's upper triangle row by row; gzipped
// when the manifest says so. About 1.2 MB for 768 dims; the search worker
// fetches it on the first board search.

import type { PackedVectors } from './bundle.ts';

export const RIDGE = 3;

export interface Whitening {
  dims: number;
  ridge: number;
  mean: Float32Array;
  // P, dims × dims, row-major.
  inverse: Float32Array;
}

// From the packed vectors as the engine reads them (int8 × scale); rows
// with no vector are skipped. `every` > 1 samples every n-th row.
export function buildWhitening(v: PackedVectors, ridge = RIDGE, every = 1): Whitening {
  const { dims: D, scales, data } = v;
  const rows: number[] = [];
  for (let r = 0; r < scales.length; r += every) if (scales[r]) rows.push(r);
  const m = rows.length;
  if (!m) throw new Error('whitening: no vectors');
  const mean = new Float64Array(D);
  for (const r of rows) for (let k = 0; k < D; k++) mean[k] += data[r * D + k] * scales[r];
  for (let k = 0; k < D; k++) mean[k] /= m;
  // Upper triangle of the covariance.
  const cov = new Float64Array(D * D);
  const x = new Float64Array(D);
  for (const r of rows) {
    for (let k = 0; k < D; k++) x[k] = data[r * D + k] * scales[r] - mean[k];
    for (let a = 0; a < D; a++) {
      const xa = x[a];
      const o = a * D;
      for (let b = a; b < D; b++) cov[o + b] += xa * x[b];
    }
  }
  let trace = 0;
  for (let a = 0; a < D; a++) trace += cov[a * D + a] / m;
  const lambda = (ridge * trace) / D;
  // Cholesky: A = Σ + λI = L Lᵀ.
  const L = new Float64Array(D * D);
  for (let i = 0; i < D; i++)
    for (let j = 0; j <= i; j++) {
      let s = cov[j * D + i] / m + (i === j ? lambda : 0);
      for (let k = 0; k < j; k++) s -= L[i * D + k] * L[j * D + k];
      L[i * D + j] = i === j ? Math.sqrt(s) : s / L[j * D + j];
    }
  // P's columns: solve L y = e_j, then Lᵀ p = y.
  const inverse = new Float32Array(D * D);
  const y = new Float64Array(D);
  const p = new Float64Array(D);
  for (let j = 0; j < D; j++) {
    for (let i = 0; i < D; i++) {
      let s = i === j ? 1 : 0;
      for (let k = j; k < i; k++) s -= L[i * D + k] * y[k];
      y[i] = i < j ? 0 : s / L[i * D + i];
    }
    for (let i = D - 1; i >= 0; i--) {
      let s = y[i];
      for (let k = i + 1; k < D; k++) s -= L[k * D + i] * p[k];
      p[i] = s / L[i * D + i];
    }
    for (let i = 0; i < D; i++) inverse[i * D + j] = p[i];
  }
  return { dims: D, ridge, mean: Float32Array.from(mean), inverse };
}

// P (v − mean).
export function whitened(w: Whitening, v: Float32Array): Float32Array {
  const D = w.dims;
  const c = new Float32Array(D);
  for (let k = 0; k < D; k++) c[k] = v[k] - w.mean[k];
  const out = new Float32Array(D);
  for (let i = 0; i < D; i++) {
    let s = 0;
    const o = i * D;
    for (let k = 0; k < D; k++) s += w.inverse[o + k] * c[k];
    out[i] = s;
  }
  return out;
}

export function packWhitening(w: Whitening): Uint8Array<ArrayBuffer> {
  const D = w.dims;
  const out = new Float32Array(1 + D + (D * (D + 1)) / 2);
  out[0] = w.ridge;
  out.set(w.mean, 1);
  let o = 1 + D;
  for (let i = 0; i < D; i++) for (let j = i; j < D; j++) out[o++] = w.inverse[i * D + j];
  return new Uint8Array(out.buffer);
}

export function unpackWhitening(buf: ArrayBuffer, dims: number): Whitening {
  const D = dims;
  const want = (1 + D + (D * (D + 1)) / 2) * 4;
  if (buf.byteLength !== want) throw new Error(`whitening: expected ${want} bytes, got ${buf.byteLength}`);
  const f = new Float32Array(buf);
  const inverse = new Float32Array(D * D);
  let o = 1 + D;
  for (let i = 0; i < D; i++)
    for (let j = i; j < D; j++) {
      inverse[i * D + j] = f[o];
      inverse[j * D + i] = f[o++];
    }
  return { dims: D, ridge: f[0], mean: f.slice(1, 1 + D), inverse };
}
