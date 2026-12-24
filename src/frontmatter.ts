import { parse } from 'yaml';

export interface ParsedMarkdown {
  data: Record<string, unknown>;
  /** The YAML text between the --- lines. */
  rawFrontmatter: string;
  body: string;
  /** 0-based line in the file where the body starts. */
  bodyStartLine: number;
  error?: string;
}

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

export function parseMarkdown(text: string): ParsedMarkdown {
  const m = FRONTMATTER.exec(text);
  if (!m) {
    return { data: {}, rawFrontmatter: '', body: text, bodyStartLine: 0 };
  }
  const raw = m[1] ?? ''; // nothing between the --- lines
  const body = text.slice(m[0].length);
  const bodyStartLine = countNewlines(m[0]);
  try {
    const parsed: unknown = parse(raw);
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    return { data, rawFrontmatter: raw, body, bodyStartLine };
  } catch (e) {
    const message = e instanceof Error ? e.message.split('\n')[0] : String(e);
    return { data: {}, rawFrontmatter: raw, body, bodyStartLine, error: message };
  }
}

/** 0-based line of a frontmatter key, or 0 when not found. */
export function frontmatterKeyLine(parsed: ParsedMarkdown, key: string): number {
  const lines = parsed.rawFrontmatter.split(/\r?\n/);
  const i = lines.findIndex(l => l.startsWith(key + ':'));
  return i < 0 ? 0 : i + 1; // +1 for the opening ---
}

export function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const v = data[key];
  if (typeof v === 'string') { return v.trim() || undefined; }
  if (typeof v === 'number' || typeof v === 'boolean') { return String(v); }
  return undefined;
}

/**
 * Turns a frontmatter list into strings. Accepts YAML arrays, comma separated
 * strings ("Read, Grep, Bash(git:*)") and space separated strings ("Read Grep").
 * Commas and spaces inside parentheses are kept.
 */
export function splitList(value: unknown): string[] {
  if (value === undefined || value === null || value === false) { return []; }
  if (Array.isArray(value)) { return value.flatMap(v => splitList(v)); }
  if (typeof value !== 'string') { return [String(value)]; }

  let depth = 0;
  let commaOutside = false;
  for (const ch of value) {
    if (ch === '(') { depth++; }
    else if (ch === ')') { depth = Math.max(0, depth - 1); }
    else if (ch === ',' && depth === 0) { commaOutside = true; }
  }

  const out: string[] = [];
  let cur = '';
  depth = 0;
  for (const ch of value) {
    if (ch === '(') { depth++; }
    else if (ch === ')') { depth = Math.max(0, depth - 1); }
    const isSep = depth === 0 && (commaOutside ? ch === ',' : /\s/.test(ch));
    if (isSep) {
      if (cur.trim()) { out.push(cur.trim()); }
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) { out.push(cur.trim()); }
  return out;
}

export function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) { if (s.charCodeAt(i) === 10) { n++; } }
  return n;
}

/** Returns a function that maps a character offset to a 0-based line. */
export function lineLocator(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) { if (text.charCodeAt(i) === 10) { starts.push(i + 1); } }
  return (offset: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) { lo = mid; } else { hi = mid - 1; }
    }
    return lo;
  };
}
