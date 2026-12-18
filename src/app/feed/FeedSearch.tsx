// The Feed's search: a bar of chips and free text with suggestions as you
// type, and a panel that opens below it with the fuzziness slider, sort and
// every facet with its counts.
//
// Typed text searches as it's typed; Enter turns it into a term chip and
// clears the field for the next. `+` (or `and`) between terms requires both,
// `or` accepts either; typed on its own and entered, it waits for the next
// term. `-word` excludes. `studio:koto` or picking a suggestion turns into a
// facet chip (a hard filter); `-studio:koto` excludes that value. Fuzziness
// decides how loosely words match and how far results reach on looks alone.
// A "/" at the start of a word opens the slash commands (commands.ts):
// `/board` turns the field into a picker of your boards, and the board
// picked becomes a chip that ranks the Feed by what would fit it.

import { LayoutGrid, Loader2, Search, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearch } from '../../search/client.ts';
import { cleared, hasText, opOf, type SearchQuery, type SearchResult, type SortMode, type Suggestion, type TermOp, type TextPill } from '../../search/engine.ts';
import { COLORS, FACETS, type FacetKey, facetByAlias, facetDef, valueLabel } from '../../search/taxonomy.ts';
import { Segmented } from '../../ui/controls.tsx';
import { plural } from '../format.ts';
import { highlightRuns } from '../fuzzy.ts';
import { isTyping } from '../keys.ts';
import { setFeedQuery, updatePrefs, useStore } from '../store.ts';
import { type BoardMatch, type FeedCommand, type FeedCommandId, feedCommand, finishedCommand, matchBoards, matchFeedCommands, trailingSlash } from './commands.ts';
import '../../styles/search.css';

const FUZZ_STOPS = [
  { at: 0, label: 'Exact', hint: 'Every term, as typed' },
  { at: 0.25, label: 'Close', hint: 'Every term, allowing typos and word starts' },
  { at: 0.5, label: 'Related', hint: 'Most terms, plus clips that look strongly alike' },
  { at: 0.75, label: 'Loose', hint: 'Some terms, plus clips that look alike' },
  { at: 1, label: 'Wide', hint: 'Anything with a resemblance' },
];

export const fuzzStop = (f: number) => FUZZ_STOPS.reduce((best, s) => (Math.abs(s.at - f) < Math.abs(best.at - f) ? s : best));

const count = (f: SearchQuery['filters'] | undefined) => Object.values(f ?? {}).reduce((n, v) => n + (v?.length ?? 0), 0);

export const isSearching = (q: SearchQuery) =>
  hasText(q) || (q.pills ?? []).length > 0 || q.similar.length > 0 || !!q.board || count(q.filters) + count(q.notFilters) > 0;

const filterCount = (q: SearchQuery) => count(q.filters) + count(q.notFilters);

type FilterSet = SearchQuery['filters'];

function toggled(set: FilterSet | undefined, facet: FacetKey, value: string, on: boolean): FilterSet {
  const cur = set?.[facet] ?? [];
  const next = on ? [...new Set([...cur, value])] : cur.filter((v) => v !== value);
  const out = { ...set, [facet]: next };
  if (!next.length) delete out[facet];
  return out;
}

function withFilter(q: SearchQuery, facet: FacetKey, value: string, on: boolean): Partial<SearchQuery> {
  return { filters: toggled(q.filters, facet, value, on) };
}

const TOKEN = /(-?)(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;

// The typed text as chips: the words between operators become one term;
// `-word` an excluding term; `field:value` a facet chip, as the engine
// resolved it (`result` must answer this text); an operator with nothing
// after it waits for the next term.
function commitText(q: SearchQuery, result: SearchResult | null): Partial<SearchQuery> {
  const pills: TextPill[] = [...(q.pills ?? [])];
  let filters = q.filters;
  let notFilters = q.notFilters ?? {};
  let op: TermOp | null = q.nextOp;
  let words: string[] = [];
  const facets = result?.text === q.text ? [...result.parsed] : [];
  const flush = () => {
    if (!words.length) return;
    pills.push({ text: words.join(' '), op: op ?? 'near' });
    words = [];
    op = null;
  };
  for (const m of q.text.matchAll(TOKEN)) {
    const [, neg, field, quoted] = m;
    let bare = m[4];
    if (!neg && !field && bare !== undefined) {
      const o = opOf(bare);
      if (o) {
        flush();
        op = o;
        continue;
      }
      if (bare.length > 1 && bare.startsWith('+')) {
        flush();
        op = 'and';
        bare = bare.slice(1);
      }
    }
    const value = quoted ?? bare ?? '';
    const word = quoted !== undefined ? `"${quoted}"` : value;
    if (field && facetByAlias(field) && value) {
      const hit = facets.shift();
      if (hit?.value) {
        if (hit.neg) notFilters = toggled(notFilters, hit.facet, hit.value, true);
        else filters = toggled(filters, hit.facet, hit.value, true);
        continue;
      }
    }
    const text = field && !facetByAlias(field) ? `${field}:${word}` : word;
    if (!text.trim()) continue;
    if (neg) {
      flush();
      pills.push({ text, op: 'near', neg: true });
    } else words.push(text);
  }
  flush();
  return { pills, filters, notFilters, nextOp: op === 'and' || op === 'or' ? op : null, text: '' };
}

// `alias:value` tokens the engine resolved, moved out of the text into chips.
function promoteParsed(q: SearchQuery, result: SearchResult | null): Partial<SearchQuery> | null {
  if (result?.text !== q.text || !result.parsed.length || result.parsed.some((p) => !p.value)) return null;
  let filters = q.filters;
  let notFilters = q.notFilters ?? {};
  for (const { facet, value, neg } of result.parsed) {
    if (neg) notFilters = toggled(notFilters, facet, value!, true);
    else filters = toggled(filters, facet, value!, true);
  }
  const text = q.text.replace(/(^|\s)-?([a-z]+):("[^"]*"?|\S+)/gi, (m, lead: string, alias: string) => (facetByAlias(alias) ? lead : m)).replace(/\s+/g, ' ').trimStart();
  return { filters, notFilters, text };
}

const OP_LABEL: Record<TermOp, string> = { near: '', and: 'and', or: 'or' };

function Swatch({ value }: { value: string }) {
  const c = COLORS.find((x) => x.value === value);
  return <span className="fs-swatch" style={{ background: c?.swatch }} />;
}

// ---- the bar ---------------------------------------------------------------------

function Highlight({ text, at }: { text: string; at: readonly number[] }) {
  return (
    <>
      {highlightRuns(text, at).map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : <Fragment key={i}>{r.text}</Fragment>))}
    </>
  );
}

export function SearchBar({ result, count, names }: { result: SearchResult | null; count: number; names: (id: string) => string }) {
  const query = useStore((s) => s.feedQuery);
  const open = useStore((s) => s.feedSearchOpen);
  const loaded = useStore((s) => s.loaded);
  const collections = useStore((s) => s.collections);
  const folders = useStore((s) => s.folders);
  const placements = useStore((s) => s.placements);
  const activeTab = useStore((s) => s.activeTab);
  const info = useSearch((s) => s.info);
  const searchError = useSearch((s) => s.error);
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [dismissed, setDismissed] = useState(false);
  // Enter came before the engine had read this text's `field:value` tokens.
  const [committing, setCommitting] = useState(false);
  // A "/word" being typed at the end of the field, kept out of the query so
  // the Feed doesn't search for it; null when there is none.
  const [slash, setSlash] = useState<string | null>(null);
  // A command picked from the menu, and what's typed into its picker.
  const [picking, setPicking] = useState<FeedCommandId | null>(null);
  const [arg, setArg] = useState('');
  // The highlighted row of the command menu or picker.
  const [menuAt, setMenuAt] = useState(0);

  const pills = query.pills ?? [];
  const board = query.board ? (collections[query.board] ?? null) : null;
  const suggestions = focused && !dismissed && slash === null && !picking && query.text.trim() ? (result?.suggestions ?? []) : [];
  const chips = useMemo(
    () => [
      ...FACETS.flatMap((def) => (query.filters[def.key] ?? []).map((value) => ({ facet: def.key, value, neg: false }))),
      ...FACETS.flatMap((def) => (query.notFilters?.[def.key] ?? []).map((value) => ({ facet: def.key, value, neg: true }))),
    ],
    [query.filters, query.notFilters],
  );
  const active = isSearching(query);

  // Distinct clips per board, for the picker and the chip.
  const clipCounts = useMemo(() => {
    const per = new Map<string, Set<string>>();
    for (const p of Object.values(placements)) {
      let set = per.get(p.collectionId);
      if (!set) per.set(p.collectionId, (set = new Set()));
      set.add(p.assetId);
    }
    return per;
  }, [placements]);
  const clipsOf = useCallback((id: string) => clipCounts.get(id)?.size ?? 0, [clipCounts]);

  const commands = slash !== null && !picking ? matchFeedCommands(slash) : [];
  const boards = useMemo(
    () => (picking === 'board' ? matchBoards(arg, Object.values(collections), clipsOf, folders, query.board ?? activeTab) : []),
    [picking, arg, collections, clipsOf, folders, query.board, activeTab],
  );
  const menuLength = picking ? boards.length : commands.length;

  useEffect(() => setHighlight(-1), [query.text]);
  useEffect(() => setMenuAt(0), [slash, picking, arg]);

  // A board that's gone (deleted, or another account's) stops steering.
  useEffect(() => {
    if (loaded && query.board && !collections[query.board]) setFeedQuery({ board: null });
  }, [loaded, query.board, collections]);

  useEffect(() => {
    if (!committing || result?.text !== query.text) return;
    setCommitting(false);
    setFeedQuery(commitText(query, result));
  }, [committing, result, query]);

  // "/" jumps to the search from anywhere outside a text field.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || isTyping(e.target)) return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, []);

  const apply = (s: Suggestion) => {
    const words = query.text.trimEnd().split(/\s+/);
    const text = s.replace === 'all' ? '' : `${words.slice(0, -1).join(' ')} `.trimStart();
    setFeedQuery({ ...withFilter(query, s.facet, s.value, true), text });
    setHighlight(-1);
  };

  const commit = () => {
    if (!query.text.trim()) return;
    // Facet tokens need the engine's reading of this exact text.
    if (/(^|\s)-?[a-z]+:\S/i.test(query.text) && result?.text !== query.text) setCommitting(true);
    else setFeedQuery(commitText(query, result));
  };

  // The picker gets the field to itself: what was typed before the command
  // becomes chips first.
  const startCommand = (cmd: FeedCommand, before = query.text) => {
    if (before.trim()) setFeedQuery(commitText({ ...query, text: before }, result));
    else if (query.text) setFeedQuery({ text: '' });
    setSlash(null);
    setPicking(cmd.id);
    setArg('');
    setDismissed(false);
  };

  const cancelPicking = () => {
    setPicking(null);
    setArg('');
  };

  const pickBoard = (m: BoardMatch) => {
    if (!m.clips) return;
    setFeedQuery({ board: m.board.id });
    cancelPicking();
  };

  // Click the board chip to pick another.
  const editBoard = () => {
    if (query.text.trim()) return;
    setSlash(null);
    setPicking('board');
    setArg('');
    input.current?.focus();
  };

  const removePill = (i: number) => setFeedQuery({ pills: pills.filter((_, j) => j !== i) });

  // Back into the field, to edit.
  const editPill = (i: number) => {
    if (query.text.trim()) return;
    const p = pills[i];
    setFeedQuery({ pills: pills.filter((_, j) => j !== i), text: `${p.neg ? '-' : ''}${p.text}`, nextOp: i > 0 && p.op !== 'near' ? p.op : query.nextOp });
    input.current?.focus();
  };

  const cycleOp = (i: number) => {
    const next: TermOp = pills[i].op === 'and' ? 'or' : 'and';
    setFeedQuery({ pills: pills.map((p, j) => (j === i ? { ...p, op: next } : p)) });
  };

  const onChange = (value: string) => {
    if (picking) {
      setArg(value);
      return;
    }
    setDismissed(false);
    setCommitting(false);
    const s = trailingSlash(value);
    if (s) {
      setSlash(s.word);
      if (s.base !== query.text) setFeedQuery({ text: s.base });
      return;
    }
    // A space after a command's full name picks it.
    const done = finishedCommand(value);
    if (done) return startCommand(done.command, done.base);
    setSlash(null);
    setFeedQuery({ text: value });
  };

  // The command menu and the picker take the arrows, Enter and Escape.
  const onMenuKey = (e: React.KeyboardEvent<HTMLInputElement>): boolean => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!menuLength) return true;
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setMenuAt((i) => (i + d + menuLength) % menuLength);
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      if (e.key === 'Tab' && !menuLength) return false;
      e.preventDefault();
      if (picking === 'board') {
        if (boards[menuAt]) pickBoard(boards[menuAt]);
      } else if (commands[menuAt]) startCommand(commands[menuAt]);
      else setSlash(null);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (picking) cancelPicking();
      else setSlash(null);
      return true;
    }
    // Backspace on an empty picker steps back to the command's name.
    if (e.key === 'Backspace' && picking && !arg) {
      e.preventDefault();
      setSlash(feedCommand(picking).label);
      cancelPicking();
      return true;
    }
    return false;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if ((picking || slash !== null) && onMenuKey(e)) return;
    if (e.key === 'ArrowDown' && suggestions.length) {
      e.preventDefault();
      setDismissed(false);
      setHighlight((h) => (h + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp' && suggestions.length) {
      e.preventDefault();
      setHighlight((h) => (h <= 0 ? suggestions.length - 1 : h - 1));
    } else if ((e.key === 'Enter' || e.key === 'Tab') && highlight >= 0 && suggestions[highlight]) {
      e.preventDefault();
      apply(suggestions[highlight]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      commit();
      setDismissed(true);
    } else if (e.key === 'Escape') {
      if (suggestions.length) setDismissed(true);
      else if (query.text) setFeedQuery({ text: '' });
      else input.current?.blur();
    } else if (e.key === 'Backspace' && !query.text && input.current?.selectionStart === 0) {
      // The rightmost chip goes first.
      if (query.nextOp) setFeedQuery({ nextOp: null });
      else if (pills.length) removePill(pills.length - 1);
      else if (chips.length) {
        const last = chips[chips.length - 1];
        setFeedQuery(last.neg ? { notFilters: toggled(query.notFilters, last.facet, last.value, false) } : withFilter(query, last.facet, last.value, false));
      } else if (query.similar.length) setFeedQuery({ similar: [] });
      else if (query.board) setFeedQuery({ board: null });
    } else if (e.key === ' ' && result?.parsed.length) {
      // A finished `client:nike` becomes a chip.
      const promoted = promoteParsed(query, result);
      if (promoted) {
        e.preventDefault();
        setFeedQuery(promoted);
      }
    }
  };

  const nFilters = filterCount(query);
  const hasChips = chips.length > 0 || pills.length > 0 || query.similar.length > 0 || !!board;
  const pickingCmd = picking ? feedCommand(picking) : null;
  const value = picking ? arg : slash !== null ? `${query.text}/${slash}` : query.text;
  const menuOpen = focused && (!!picking || slash !== null);
  const boardClips = board ? clipsOf(board.id) : 0;
  // The board's clips can't be compared until the vectors arrive.
  const looksPending = !!board && !!result?.board && result.board.clips > 0 && !result.board.compared && !!info?.count && !info.model && !searchError;
  return (
    <div className={`fs ${focused ? 'focused' : ''}`}>
      <div className="fs-bar" onPointerDown={(e) => e.target === e.currentTarget && (e.preventDefault(), input.current?.focus())}>
        <Search size={14} className="fs-icon" />
        {board && (
          <span className="fs-chip board" title={`Clips that would fit “${board.name}” (${plural(boardClips, 'clip')} on it). Click to pick another board`}>
            <LayoutGrid size={11} />
            <span className="k">Fits</span>
            <span className="v" onClick={editBoard}>
              {board.name}
            </span>
            <button type="button" aria-label={`Stop fitting ${board.name}`} onClick={() => setFeedQuery({ board: null })}>
              <X size={11} strokeWidth={2.5} />
            </button>
          </span>
        )}
        {query.similar.length > 0 && (
          <span className="fs-chip similar" title={query.similar.map(names).join('\n')}>
            <Sparkles size={11} />
            <span className="v">
              Like {names(query.similar[0])}
              {query.similar.length > 1 ? ` +${query.similar.length - 1}` : ''}
            </span>
            <button type="button" aria-label="Remove" onClick={() => setFeedQuery({ similar: [] })}>
              <X size={11} strokeWidth={2.5} />
            </button>
          </span>
        )}
        {chips.map(({ facet, value, neg }) => (
          <span key={`${neg ? '-' : ''}${facet}:${value}`} className={`fs-chip ${neg ? 'neg' : ''}`}>
            {facet === 'color' && <Swatch value={value} />}
            <span className="k">{neg ? `Not ${facetDef(facet).label.toLowerCase()}` : facetDef(facet).label}</span>
            <span className="v">{valueLabel(facet, value)}</span>
            <button
              type="button"
              aria-label={`Remove ${valueLabel(facet, value)}`}
              onClick={() => setFeedQuery(neg ? { notFilters: toggled(query.notFilters, facet, value, false) } : withFilter(query, facet, value, false))}
            >
              <X size={11} strokeWidth={2.5} />
            </button>
          </span>
        ))}
        {pills.map((p, i) => (
          <Fragment key={`${i}:${p.text}`}>
            {i > 0 && !p.neg && p.op !== 'near' && (
              <button type="button" className="fs-op" title={p.op === 'and' ? 'Both required. Click for either' : 'Either one. Click to require both'} onClick={() => cycleOp(i)}>
                {OP_LABEL[p.op]}
              </button>
            )}
            <span className={`fs-chip term ${p.neg ? 'neg' : ''}`}>
              {p.neg && <span className="k">Not</span>}
              <span className="v" title="Click to edit" onClick={() => editPill(i)}>
                {p.text}
              </span>
              <button type="button" aria-label={`Remove ${p.text}`} onClick={() => removePill(i)}>
                <X size={11} strokeWidth={2.5} />
              </button>
            </span>
          </Fragment>
        ))}
        {query.nextOp && (
          <button type="button" className="fs-op pending" title="Waiting for the next term. Click to remove" onClick={() => setFeedQuery({ nextOp: null })}>
            {OP_LABEL[query.nextOp]}
          </button>
        )}
        {pickingCmd && (
          <span className="fs-cmd" title="Esc to cancel">
            <pickingCmd.icon size={11} />/{pickingCmd.label}
          </span>
        )}
        <input
          ref={input}
          value={value}
          placeholder={pickingCmd ? pickingCmd.placeholder : query.nextOp ? 'Next term…' : hasChips ? 'Refine…' : 'Search clips, studios, techniques… or / for commands'}
          spellCheck={false}
          aria-label={pickingCmd ? pickingCmd.placeholder : 'Search the Feed'}
          aria-autocomplete="list"
          aria-expanded={suggestions.length > 0 || menuOpen}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            cancelPicking();
          }}
        />
        {(result?.semantic === 'pending' || looksPending) && (
          <Loader2 size={13} className="fs-pending" aria-label="Matching by look…" />
        )}
        <span className="fs-count" title={active ? `${count} of ${result?.total ?? count} clips` : undefined}>
          {count.toLocaleString()}
        </span>
        {active && (
          <button type="button" className="fs-clear" aria-label="Clear search" title="Clear search" onClick={() => setFeedQuery(cleared())}>
            <X size={13} strokeWidth={2.4} />
          </button>
        )}
        <button
          type="button"
          className="fs-toggle"
          aria-pressed={open}
          aria-label="Filters"
          title="Filters and fuzziness"
          onClick={() => updatePrefs({ feedSearchOpen: !open })}
        >
          <SlidersHorizontal size={14} />
          {nFilters > 0 && <span className="fs-badge">{nFilters}</span>}
        </button>
      </div>
      {menuOpen && picking === 'board' && (
        <div className="fs-suggest fs-menu" role="listbox" aria-label="Boards">
          <div className="fs-menu-title">{arg.trim() ? 'Boards' : 'Your boards'}</div>
          {boards.map((m, i) => (
            <button
              key={m.board.id}
              type="button"
              role="option"
              aria-selected={i === menuAt}
              aria-disabled={!m.clips}
              className={`fs-option board ${m.clips ? '' : 'empty'}`}
              title={m.clips ? undefined : 'Nothing on this board to go by yet'}
              onPointerDown={(e) => e.preventDefault()}
              onPointerEnter={() => setMenuAt(i)}
              onClick={() => pickBoard(m)}
            >
              <LayoutGrid size={13} className="ic" />
              <span className="v">
                <Highlight text={m.board.name} at={m.name?.at ?? []} />
              </span>
              {m.path && <span className="path">{m.path}</span>}
              <span className="n">{m.clips ? plural(m.clips, 'clip') : 'Empty'}</span>
            </button>
          ))}
          {!boards.length && <div className="fs-menu-empty">{Object.keys(collections).length ? `No boards match “${arg.trim()}”` : 'No boards yet. Make a collection first'}</div>}
        </div>
      )}
      {menuOpen && !picking && (
        <div className="fs-suggest fs-menu" role="listbox" aria-label="Commands">
          {commands.map((c, i) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={i === menuAt}
              className="fs-option cmd"
              onPointerDown={(e) => e.preventDefault()}
              onPointerEnter={() => setMenuAt(i)}
              onClick={() => startCommand(c)}
            >
              <c.icon size={13} className="ic" />
              <span className="slash">/{c.label}</span>
              <span className="hint">{c.hint}</span>
            </button>
          ))}
          {!commands.length && <div className="fs-menu-empty">No command “/{slash}”</div>}
        </div>
      )}
      {suggestions.length > 0 && (
        <div className="fs-suggest" role="listbox">
          {suggestions.map((s, i) => (
            <button
              key={`${s.facet}:${s.value}`}
              type="button"
              role="option"
              aria-selected={i === highlight}
              className="fs-option"
              onPointerDown={(e) => e.preventDefault()}
              onPointerEnter={() => setHighlight(i)}
              onClick={() => apply(s)}
            >
              <span className="k">{facetDef(s.facet).label}</span>
              {s.facet === 'color' && <Swatch value={s.value} />}
              <span className="v">{s.label}</span>
              <span className="n">{s.count.toLocaleString()}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- the panel -------------------------------------------------------------------

const SHOWN = 10;

export function SearchPanel({ result }: { result: SearchResult | null }) {
  const query = useStore((s) => s.feedQuery);
  const [expanded, setExpanded] = useState<Partial<Record<FacetKey, boolean>>>({});
  const ranked = hasText(query) || query.similar.length > 0 || !!query.board;
  const stop = fuzzStop(query.fuzziness);
  const looks = result ? result.ids.length - result.textMatches : 0;

  return (
    <div className="fs-panel">
      <div className="fs-controls">
        <label className={`fs-fuzz ${ranked ? '' : 'idle'}`} title={ranked ? stop.hint : 'Fuzziness applies to typed text, “Similar” and board searches'}>
          <span className="fs-label">Fuzziness</span>
          <span className="fs-end">Exact</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={query.fuzziness}
            style={{ '--fill': `${query.fuzziness * 100}%` } as React.CSSProperties}
            onChange={(e) => setFeedQuery({ fuzziness: Number(e.target.value) })}
          />
          <span className="fs-end">Wide</span>
          <span className="fs-stop">{stop.label}</span>
        </label>
        <Segmented<SortMode>
          label="Order"
          value={query.sort}
          options={[
            { value: 'relevance', label: 'Best match' },
            { value: 'shuffle', label: 'Shuffle' },
            { value: 'newest', label: 'Newest' },
          ]}
          onChange={(sort) => setFeedQuery({ sort })}
        />
      </div>
      <p className="fs-syntax">
        <kbd>Enter</kbd> adds a term · <kbd>+</kbd> needs both · <kbd>or</kbd> either · <kbd>-word</kbd> leaves out · <kbd>studio:koto</kbd> filters · <kbd>/board</kbd> fits a board
      </p>
      {ranked && result && (
        <div className="fs-summary">
          {result.textMatches > 0 && <span>{result.textMatches.toLocaleString()} match the words</span>}
          {looks > 0 && <span>{looks.toLocaleString()} {query.board && !hasText(query) ? 'would fit the board' : 'look related'}</span>}
          {result.board && result.board.strands > 1 && <span className="muted">in {result.board.strands} strands of look</span>}
          {result.semantic === 'off' && hasText(query) && <span className="muted">visual matching unavailable</span>}
        </div>
      )}
      <div className="fs-facets">
        {FACETS.map((def) => {
          const values = result?.facets[def.key] ?? [];
          if (!values.length) return null;
          const selected = new Set(query.filters[def.key] ?? []);
          const isOpen = expanded[def.key] || values.length <= SHOWN + 2;
          const shown = isOpen ? values : values.filter(([v], i) => i < SHOWN || selected.has(v));
          return (
            <section key={def.key} className={`fs-facet ${def.key}`}>
              <h3>
                {def.label}
                {selected.size > 0 && (
                  <button type="button" className="fs-reset" onClick={() => setFeedQuery({ filters: Object.fromEntries(Object.entries(query.filters).filter(([k]) => k !== def.key)) })}>
                    Clear
                  </button>
                )}
              </h3>
              <div className={`fs-values ${isOpen && values.length > 40 ? 'long' : ''}`}>
                {shown.map(([value, n]) => (
                  <button
                    key={value}
                    type="button"
                    className="fs-value"
                    aria-pressed={selected.has(value)}
                    disabled={!n && !selected.has(value)}
                    title={def.key === 'color' ? valueLabel(def.key, value) : undefined}
                    onClick={() => setFeedQuery(withFilter(query, def.key, value, !selected.has(value)))}
                  >
                    {def.key === 'color' && <Swatch value={value} />}
                    <span className="v">{valueLabel(def.key, value)}</span>
                    <span className="n">{n.toLocaleString()}</span>
                  </button>
                ))}
                {values.length > SHOWN + 2 && (
                  <button type="button" className="fs-more" onClick={() => setExpanded((x) => ({ ...x, [def.key]: !isOpen }))}>
                    {isOpen ? 'Fewer' : `${values.length - SHOWN} more`}
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
