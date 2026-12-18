// Checks for fuzzy matching and the Feed's slash commands: run with `npm test`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Collection, Folder } from '../../src/data/model.ts';
import { exactFeedCommand, finishedCommand, matchBoards, matchFeedCommands, trailingSlash } from '../../src/app/feed/commands.ts';
import { fuzzy, highlightRuns } from '../../src/app/fuzzy.ts';

test('fuzzy: starts beat word starts beat insides beat letters in order', () => {
  const s = (q: string, t: string) => fuzzy(q, t)?.score ?? 0;
  assert.ok(s('mood', 'Moodboard') > s('mood', 'Nike moodboard'));
  assert.ok(s('board', 'Nike board') > s('oard', 'Nike board'));
  assert.ok(s('oard', 'Nike board') > s('nkb', 'Nike board'));
  assert.ok(s('nkb', 'Nike board') > 0);
  assert.equal(s('zz', 'Nike board'), 0);
});

test('fuzzy: every word must match, in any order, and accents fold', () => {
  assert.ok(fuzzy('q4 nike', 'Nike — Q4 campaign'));
  assert.equal(fuzzy('q4 adidas', 'Nike — Q4 campaign'), null);
  assert.deepEqual(fuzzy('cafe', 'Café loops')?.at, [0, 1, 2, 3]);
  // Letters spread across the whole name don't count.
  assert.equal(fuzzy('ae', 'a long winding name with an e at the very end'.replace(/e/g, 'x') + 'e'), null);
});

test('fuzzy: letters in order prefer word starts', () => {
  assert.deepEqual(fuzzy('nkc', 'Nike Campaign')?.at, [0, 2, 5]);
  // Jumps between words are cheap; it's gaps inside a word that count.
  assert.deepEqual(fuzzy('spgl', 'Test · Space and globes')?.at, [7, 8, 17, 18]);
  assert.deepEqual(
    highlightRuns('Nike', [0, 1]).map((r) => [r.text, r.hit]),
    [
      ['Ni', true],
      ['ke', false],
    ],
  );
});

test('a slash at the start of a word, at the end of the text, is a command', () => {
  assert.deepEqual(trailingSlash('/bo'), { base: '', word: 'bo' });
  assert.deepEqual(trailingSlash('chrome /'), { base: 'chrome ', word: '' });
  assert.equal(trailingSlash('a/b'), null);
  assert.equal(trailingSlash('/board '), null);
  assert.deepEqual(matchFeedCommands('bo').map((c) => c.id), ['board']);
  assert.deepEqual(matchFeedCommands('zzz'), []);
  assert.equal(exactFeedCommand('Board')?.id, 'board');
  assert.equal(exactFeedCommand('boa'), undefined);
  assert.deepEqual(finishedCommand('globe /board ') && { ...finishedCommand('globe /board '), command: 'board' }, { base: 'globe ', command: 'board' });
  assert.equal(finishedCommand('globe /boa '), null);
  assert.equal(finishedCommand('globe/board '), null);
});

test('boards match by name, then folder; with nothing typed the current one leads', () => {
  const board = (id: string, name: string, updatedAt: number, folderId: string | null = null): Collection => ({
    id,
    name,
    folderId,
    coverAssetId: null,
    lastDrop: null,
    createdBy: 'me',
    isPublic: false,
    slug: null,
    createdAt: 0,
    updatedAt,
  });
  const folders: Record<string, Folder> = { f: { id: 'f', name: 'Clients', parentId: null, createdBy: 'me', createdAt: 0, updatedAt: 0 } };
  const boards = [board('a', 'Liquid chrome', 3), board('b', 'Nike Q4', 1, 'f'), board('c', 'Type in motion', 2)];
  const clips = (id: string) => ({ a: 4, b: 9, c: 0 })[id] ?? 0;
  assert.deepEqual(matchBoards('', boards, clips, folders).map((m) => m.board.id), ['a', 'c', 'b']);
  assert.deepEqual(matchBoards('', boards, clips, folders, 'b').map((m) => m.board.id), ['b', 'a', 'c']);
  assert.deepEqual(matchBoards('nike', boards, clips, folders).map((m) => m.board.id), ['b']);
  // The folder's name finds it too, below a hit on a name.
  const clients = matchBoards('clients', boards, clips, folders);
  assert.deepEqual(clients.map((m) => [m.board.id, m.path, m.clips]), [['b', 'Clients', 9]]);
  assert.equal(clients[0].name, null);
  assert.deepEqual(matchBoards('chr', boards, clips, folders)[0].name?.at, [7, 8, 9]);
});
