/**
 * GH-003: text taken from untrusted sources (page titles, console messages,
 * PR text, model output) is made inert before it is placed in a GitHub
 * comment or check run.
 */

const ZERO_WIDTH = '​';
const TICK = '`';

export interface EscapeMarkdownOptions {
  /**
   * How `&`, `<` and `>` are made inert. `entity` (the default) writes character references (`&amp;`); `backslash`
   * writes Markdown backslash escapes (`\&`), which GitHub renders as the character itself, so the raw Markdown
   * carries no entity a reader of the source would see (GH-011). Either way no tag or entity survives.
   */
  html?: 'entity' | 'backslash';
}

/** Escape for inline use in GitHub-flavoured Markdown. */
export function escapeMarkdown(input: string, maxLength = 500, opts: EscapeMarkdownOptions = {}): string {
  let s = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r?\n/g, ' ');
  if (s.length > maxLength) s = s.slice(0, maxLength - 1) + '…';
  if (opts.html === 'backslash') {
    // One pass: Markdown control characters and the HTML ones, each escaped by a backslash.
    s = s.replace(/([\\`*_{}[\]()#+\-!|~&<>])/g, '\\$1');
  } else {
    // HTML first, so no tag or entity survives.
    s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // Markdown control characters.
    s = s.replace(/([\\`*_{}[\]()#+\-!|~])/g, '\\$1');
  }
  // Mentions and issue references must not notify or link.
  s = s.replace(/@/g, '@' + ZERO_WIDTH).replace(/\\#(?=\d)/g, '\\#' + ZERO_WIDTH);
  // Bare URLs must not auto-link.
  s = s.replace(/(https?):\/\//gi, '$1:' + ZERO_WIDTH + '//').replace(/\bwww\./gi, 'www' + ZERO_WIDTH + '.');
  return s;
}

function longestTickRun(s: string): number {
  let longest = 0;
  for (const m of s.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return longest;
}

/** Wrap untrusted text in a code span that cannot be closed from inside. */
export function codeSpan(input: string, maxLength = 300): string {
  let s = input.replace(/[\u0000-\u001F\u007F]/g, ' ');
  if (s.length > maxLength) s = s.slice(0, maxLength - 1) + '…';
  const fence = TICK.repeat(longestTickRun(s) + 1);
  const pad = s.startsWith(TICK) || s.endsWith(TICK) || s === '' ? ' ' : '';
  return fence + pad + s.replace(/@/g, '@' + ZERO_WIDTH) + pad + fence;
}

/** Fenced block for multi-line untrusted text. */
export function codeBlock(input: string, lang = '', maxLength = 4000): string {
  let s = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (s.length > maxLength) s = s.slice(0, maxLength - 1) + '…';
  const fence = TICK.repeat(Math.max(2, longestTickRun(s)) + 1);
  return fence + lang.replace(/[^a-z0-9]/gi, '') + '\n' + s + '\n' + fence;
}

export function escapeHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
