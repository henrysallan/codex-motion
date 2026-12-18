// Slash commands in the Feed's search. A "/" at the start of a word opens a
// menu of them, fuzzy-filtered as you type; Enter, Tab or a space after a
// command's full name picks one, and the bar turns into that command's own
// picker (FeedSearch.tsx). `/board` picks one of your boards, and the Feed
// then ranks clips by how well they'd fit it.

import { LayoutGrid, type LucideIcon } from 'lucide-react';
import type { Collection, Folder } from '../../data/model.ts';
import { fuzzy, type FuzzyHit } from '../fuzzy.ts';

export type FeedCommandId = 'board';

export interface FeedCommand {
  id: FeedCommandId;
  // Shown after the slash.
  label: string;
  hint: string;
  // Names it answers to, the label first.
  names: string[];
  icon: LucideIcon;
  // The picker's placeholder.
  placeholder: string;
}

export const FEED_COMMANDS: FeedCommand[] = [
  {
    id: 'board',
    label: 'board',
    hint: 'Clips that would fit one of your boards',
    names: ['board', 'boards', 'collection', 'moodboard', 'fit'],
    icon: LayoutGrid,
    placeholder: 'Find a board…',
  },
];

export const feedCommand = (id: FeedCommandId) => FEED_COMMANDS.find((c) => c.id === id)!;

// A "/word" being typed at the end of the text: the text before it (with
// its space) and the word after the slash.
const SLASH = /(^|\s)\/([\w-]*)$/;

export function trailingSlash(text: string): { base: string; word: string } | null {
  const m = SLASH.exec(text);
  return m ? { base: text.slice(0, m.index + m[1].length), word: m[2] } : null;
}

// A command's full name and a space at the end of the text, typed or
// pasted: the text before it and the command.
export function finishedCommand(text: string): { base: string; command: FeedCommand } | null {
  const m = /(^|\s)\/([\w-]+) $/.exec(text);
  const command = m && exactFeedCommand(m[2]);
  return command ? { base: text.slice(0, m.index + m[1].length), command } : null;
}

export function matchFeedCommands(word: string): FeedCommand[] {
  return FEED_COMMANDS.map((c) => ({ c, s: Math.max(...c.names.map((n) => fuzzy(word, n)?.score ?? 0)) }))
    .filter((m) => m.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((m) => m.c);
}

// The command whose name is exactly the word, for space-to-pick.
export const exactFeedCommand = (word: string) => FEED_COMMANDS.find((c) => c.names.includes(word.toLowerCase()));

// ---- boards ----------------------------------------------------------------------

export interface BoardMatch {
  board: Collection;
  // The folders it's filed in, outermost first, joined.
  path: string;
  // Distinct clips on it.
  clips: number;
  // Where the query hit the name, if it did.
  name: FuzzyHit | null;
}

function pathOf(id: string | null, folders: Record<string, Folder>): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (let f = id ? folders[id] : undefined; f && !seen.has(f.id); f = f.parentId ? folders[f.parentId] : undefined) {
    seen.add(f.id);
    names.unshift(f.name);
  }
  return names.join(' / ');
}

// Boards for what's typed, best first: a hit on the name beats one that
// needs the folder's name too. With nothing typed, `first` (the board
// you're on) leads and the rest go by when they last changed.
export function matchBoards(
  query: string,
  boards: Collection[],
  clipsOf: (id: string) => number,
  folders: Record<string, Folder>,
  first: string | null = null,
  limit = 8,
): BoardMatch[] {
  const out: (BoardMatch & { score: number })[] = [];
  for (const board of boards) {
    const path = pathOf(board.folderId, folders);
    const name = fuzzy(query, board.name);
    const inPath = !name && path ? fuzzy(query, `${path} ${board.name}`) : null;
    const score = name ? name.score : inPath ? inPath.score * 0.6 : 0;
    if (!score) continue;
    out.push({ board, path, clips: clipsOf(board.id), name, score });
  }
  return out
    .sort((a, b) => b.score - a.score || +(b.board.id === first) - +(a.board.id === first) || b.board.updatedAt - a.board.updatedAt)
    .slice(0, limit)
    .map(({ score: _score, ...m }) => m);
}
