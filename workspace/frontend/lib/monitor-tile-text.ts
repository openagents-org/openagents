/** Text shaping for the monitor wall's tiles: a reply or a step, read at a glance. */

export type TileStepKind = 'thinking' | 'tool' | 'note' | 'compacting';
export interface TileStep {
  kind: TileStepKind;
  /** Tool name for a tool step ("Bash", "Edit"), else empty. */
  tool: string;
  /** What to show: the command, file or the agent's own words. */
  label: string;
}

const TOOL_LINE = /^([A-Z][A-Za-z0-9_]{1,30}) › ([\s\S]*)$/;

/**
 * A shell command without the "go to the folder first" preamble, which is
 * the same on every line of a run and pushes the real command off the tile.
 */
export function shortCommand(command: string): string {
  let rest = command.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = rest.replace(/^(?:cd|pushd)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, '');
    if (next === rest || !next) break;
    rest = next;
  }
  return rest;
}

/** One status or thinking message, as a tile shows it. */
export function parseTileStep(content: string, messageType: string): TileStep {
  const text = content.trim();
  const bare = /^thinking(\.\.\.|…)?$/i.test(text);
  if (messageType === 'thinking' || bare) {
    const said = text.match(/^\*\*Thinking:\*\*\n([\s\S]+)$/)?.[1]?.trim() ?? (bare ? '' : text);
    return said ? { kind: 'note', tool: '', label: oneLine(said) } : { kind: 'thinking', tool: '', label: '' };
  }
  const legacy = text.match(/\*\*Using tool:\*\*\s*`([^`]+)`/);
  if (legacy) {
    const tool = legacy[1].replace(/^mcp__[^_]+__/, '');
    const detail = text.match(/'file_path':\s*'([^']+)'/)?.[1] ?? text.match(/'command':\s*'([^']+)'/)?.[1] ?? '';
    return { kind: 'tool', tool, label: tool === 'Bash' ? shortCommand(detail) : detail };
  }
  const running = text.match(/\*\*Running:\*\*\s*`([^`]+)`/);
  if (running) return { kind: 'tool', tool: 'Bash', label: shortCommand(running[1]) };
  const editing = text.match(/\*\*Editing:\*\*\s*`([^`]+)`/);
  if (editing) return { kind: 'tool', tool: 'Edit', label: editing[1] };
  const line = text.match(TOOL_LINE);
  if (line) {
    const tool = line[1].replace(/^mcp__[^_]+__/, '');
    return { kind: 'tool', tool, label: tool === 'Bash' ? shortCommand(line[2]) : oneLine(line[2]) };
  }
  if (/^compacting\b|context compact/i.test(text)) return { kind: 'compacting', tool: '', label: '' };
  return { kind: 'note', tool: '', label: oneLine(stripInline(text)) };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function stripInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_](\S(?:[^*_\n]*\S)?)[*_](?=$|[\s).,;:!?])/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1');
}

/**
 * A reply as short paragraphs of plain text. Markdown marks are removed
 * instead of shown: a table becomes one line per row, a heading its words,
 * a list keeps one item per line.
 */
export function tileReplyParagraphs(markdown: string, maxChars = 1400): string[] {
  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = () => { if (current.length) paragraphs.push(current.join('\n')); current = []; };
  let used = 0;
  for (const raw of markdown.split('\n')) {
    if (used >= maxChars) break;
    let line = raw.trim();
    if (/^(```|~~~)/.test(line)) continue;
    if (!line || /^(-{3,}|\*{3,}|_{3,})$/.test(line)) { flush(); continue; }
    if (line.startsWith('|')) {
      if (/^[|\s:-]+$/.test(line)) continue; // the rule under a table's header
      line = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(' · ');
    } else if (/^#{1,6}\s/.test(line)) {
      flush();
      line = line.replace(/^#{1,6}\s+/, '');
    } else {
      line = line.replace(/^>\s?/, '').replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '• ');
    }
    line = stripInline(line).replace(/\s+/g, ' ').trim();
    if (!line) continue;
    current.push(line);
    used += line.length;
  }
  flush();
  return paragraphs;
}

/** "40s", "4m", "1h 5m": how long an agent has been at it. */
export function elapsedShort(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
}
