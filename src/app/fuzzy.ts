// Fuzzy matching for short names: slash commands, board names. Each word of
// the query must turn up in the text, in any order. A word that starts the
// text beats one that starts a word in it, which beats one inside a word,
// which beats its letters in order with gaps; within each, earlier and
// tighter wins. `at` lists the matched character positions, for
// highlighting.

export interface FuzzyHit {
  score: number;
  at: number[];
}

// Lowercased and stripped of accents one character at a time, so positions
// in the folded text are positions in the original.
const fold = (s: string) => Array.from(s, (ch) => (ch.length === 1 ? (ch.normalize('NFKD')[0] ?? ch).toLowerCase() : ch)).join('');

const isWordStart = (t: string, i: number) => i === 0 || !/[a-z0-9]/.test(t[i - 1]);

function matchWord(q: string, t: string): FuzzyHit | null {
  const range = (from: number) => Array.from({ length: q.length }, (_, k) => from + k);
  if (t.startsWith(q)) return { score: 400 - t.length / 100, at: range(0) };
  for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + 1)) if (isWordStart(t, i)) return { score: 300 - i / 10, at: range(i) };
  const inside = t.indexOf(q);
  if (inside >= 0) return { score: 200 - inside, at: range(inside) };
  return inOrder(q, t, true) ?? inOrder(q, t, false);
}

// Letters in order. With `starts`, each letter goes to a later word start
// when there is one ("spgl" finds Space and GLobes, not the s in "test");
// jumping to a word start is cheap, a gap inside a word isn't.
function inOrder(q: string, t: string, starts: boolean): FuzzyHit | null {
  const at: number[] = [];
  let from = 0;
  let inner = 0;
  let jumps = 0;
  let wordStarts = 0;
  for (const ch of q) {
    let i = t.indexOf(ch, from);
    if (i < 0) return null;
    if (starts && !isWordStart(t, i))
      for (let j = t.indexOf(ch, i + 1); j >= 0; j = t.indexOf(ch, j + 1))
        if (isWordStart(t, j)) {
          i = j;
          break;
        }
    if (at.length && i > from) {
      if (isWordStart(t, i)) jumps += i - from;
      else inner += i - from;
    }
    if (isWordStart(t, i)) wordStarts++;
    at.push(i);
    from = i + 1;
  }
  // Too scattered to mean anything.
  if (inner > Math.max(6, q.length * 2)) return null;
  return { score: Math.min(190, Math.max(1, 100 - inner * 3 - jumps * 0.5 - at[0] * 0.2 + wordStarts * 6)), at };
}

export function fuzzy(query: string, text: string): FuzzyHit | null {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return { score: 1, at: [] };
  const t = fold(text);
  let score = 0;
  const at = new Set<number>();
  for (const w of words) {
    const hit = matchWord(w, t);
    if (!hit) return null;
    score += hit.score;
    for (const i of hit.at) at.add(i);
  }
  return { score, at: [...at].sort((a, b) => a - b) };
}

// The text cut into runs, matched or not, for drawing a highlight.
export function highlightRuns(text: string, at: readonly number[]): { text: string; hit: boolean }[] {
  const hits = new Set(at);
  const out: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = hits.has(i);
    const last = out[out.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else out.push({ text: text[i], hit });
  }
  return out;
}
