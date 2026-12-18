// Slash commands in text boxes: type "/" at the start of a word, then a
// command. The menu fuzzy-filters as you type; Enter or Tab runs the
// highlighted command, and a space after a command's full name runs it.

import { type LucideIcon, ListChecks } from 'lucide-react';
import { fuzzy } from '../fuzzy.ts';
import { ensureCaretLine, setCheck } from './lines.ts';

export interface SlashCommand {
  id: string;
  label: string;
  hint: string;
  // Names it answers to; the first is the one shown.
  names: string[];
  icon: LucideIcon;
  // Runs with the command's text already removed and the caret where it was.
  run(root: HTMLElement): void;
}

export const COMMANDS: SlashCommand[] = [
  {
    id: 'checklist',
    label: 'Checklist',
    hint: 'Each line gets a checkbox',
    names: ['checklist', 'todo', 'task', 'checkbox'],
    icon: ListChecks,
    run(root) {
      const line = ensureCaretLine(root);
      if (line) setCheck(line, false);
    },
  },
];

// A "/" at the start of a word, and what's been typed after it.
const TOKEN = /(?:^|\s)\/([\w-]*)$/;

export function slashQuery(before: string): string | null {
  return TOKEN.exec(before)?.[1] ?? null;
}

// Commands matching a query, best first.
export function matchCommands(query: string): SlashCommand[] {
  return COMMANDS.map((c) => ({ c, s: Math.max(...[c.label, ...c.names].map((n) => fuzzy(query, n)?.score ?? 0)) }))
    .filter((m) => m.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((m) => m.c);
}

// The command whose name is exactly the query, for space-to-run.
export function exactCommand(query: string): SlashCommand | undefined {
  const q = query.toLowerCase();
  return COMMANDS.find((c) => c.names.includes(q));
}
