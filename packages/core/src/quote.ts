/**
 * Where an intent item's quote comes from (INTENT-007, CLASS-013).
 *
 * A quote grounds an item only when it occurs, after normalisation, inside ONE
 * block of text the pull request shows a reader:
 *
 * - author text: the title, each paragraph, list item, heading, quote or table
 *   row of the description (HTML comments, struck-through text and markup
 *   removed), and each label;
 * - diff text: each changed file path, and each run of consecutive ADDED patch
 *   lines. Removed lines are text the change deletes and context lines are
 *   text it leaves alone, so neither states what the change does.
 *
 * Normalisation forgives what a careful copy loses, never what changes the
 * words: Unicode compatibility forms (NFKC), invisible format characters
 * (zero-width spaces and joiners, bidirectional controls), case, punctuation
 * and markdown symbols, and runs of whitespace. Letters are never mapped to
 * other letters, so a homoglyph (Cyrillic "а" for Latin "a") does not match,
 * and there is no similarity score: the normalised quote must be a substring
 * of one normalised block. Because a quote must sit inside one block, it
 * cannot be assembled from fragments of different places.
 */

/** The pull request text an intent item's quote must come from (INTENT-007). */
export interface PullRequestText {
  title: string;
  body: string;
  labels?: readonly string[];
  files: readonly { path: string; patch?: string | undefined }[];
  /**
   * The pull request's commit messages, when fetched (bounded). They never ground a quote (INTENT-007); they
   * count only as the author's words stating a property class for an item quoting the diff (CLASS-023).
   */
  commitMessages?: readonly string[] | undefined;
}

/** `author`: title, visible description or a label. `diff`: a changed file path or added patch lines. */
export type QuoteOrigin = 'author' | 'diff';

/** A model-inferred item's quote must be at least this long once normalised, so a stray word cannot ground it. */
export const MIN_MODEL_QUOTE_CHARS = 12;

/** Invisible characters: Unicode format characters (zero-width, bidi controls, soft hyphen) and the Hangul fillers. */
const INVISIBLE = /[\p{Cf}͏ᅟᅠㅤﾠ]/gu;

/** The comparison form of a quote or of a block of pull request text. */
export function normaliseQuoteText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Remove `open … close` spans (an unterminated span hides the rest, as a browser would). */
function withoutSpans(text: string, open: string, close: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = text.indexOf(open, pos);
    if (start === -1) return out + text.slice(pos);
    out += text.slice(pos, start) + ' ';
    const end = text.indexOf(close, start + open.length);
    if (end === -1) return out;
    pos = end + close.length;
  }
}

/**
 * The description as a reader sees it: no HTML comments, no struck-through
 * text (it is shown as withdrawn, not stated), no tags or attributes.
 */
function visibleDescription(body: string): string {
  let text = body.replace(INVISIBLE, '');
  text = withoutSpans(text, '<!--', '-->');
  text = text.replace(/~~[\s\S]*?~~/g, ' ');
  text = text.replace(/<(del|s|strike)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  text = text.replace(/<\/?[a-z][^>]*>/gi, ' ');
  return text;
}

const BLOCK_START = /^\s*(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>|\||```|~~~)/;

/** Paragraphs, list items, headings, block quotes and table rows of the description. */
function descriptionBlocks(body: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) blocks.push(current.join('\n'));
    current = [];
  };
  for (const line of visibleDescription(body).split('\n')) {
    if (line.trim() === '') {
      flush();
      continue;
    }
    if (BLOCK_START.test(line)) flush();
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * Runs of consecutive added lines of a patch, without the `+` marker. Hunk
 * headers, context lines and removed lines end a run and are never text.
 */
export function addedRuns(patch: string): string[] {
  const runs: string[] = [];
  let current: string[] = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) current.push(line.slice(1));
    else if (current.length) {
      runs.push(current.join('\n'));
      current = [];
    }
  }
  if (current.length) runs.push(current.join('\n'));
  return runs;
}

/** The author's blocks as a reader sees them, not normalised: the title, each visible block of the description, each label. */
export function authorTextBlocks(pr: Pick<PullRequestText, 'title' | 'body' | 'labels'>): string[] {
  return [pr.title, ...descriptionBlocks(pr.body), ...(pr.labels ?? [])].filter((t) => t.trim() !== '');
}

/** Every block of the pull request a quote may come from, normalised, with its origin. */
export function quoteBlocks(pr: PullRequestText): { origin: QuoteOrigin; text: string }[] {
  const author = [pr.title, ...descriptionBlocks(pr.body), ...(pr.labels ?? [])];
  const diff = pr.files.flatMap((f) => [f.path, ...(f.patch === undefined ? [] : addedRuns(f.patch))]);
  return [...author.map((t) => ({ origin: 'author' as const, text: normaliseQuoteText(t) })), ...diff.map((t) => ({ origin: 'diff' as const, text: normaliseQuoteText(t) }))].filter(
    (b) => b.text !== '',
  );
}

/**
 * INTENT-007: where the quote occurs, preferring the author's own text; null
 * when it occurs in no single block.
 */
export function quoteOrigin(quote: string, pr: PullRequestText): QuoteOrigin | null {
  const q = normaliseQuoteText(quote);
  if (q === '') return null;
  const blocks = quoteBlocks(pr);
  if (blocks.some((b) => b.origin === 'author' && b.text.includes(q))) return 'author';
  if (blocks.some((b) => b.origin === 'diff' && b.text.includes(q))) return 'diff';
  return null;
}

/** INTENT-007: whether a quote occurs in one visible block of the pull request (see the module comment). */
export function quoteInPullRequest(quote: string, pr: PullRequestText): boolean {
  return quoteOrigin(quote, pr) !== null;
}

/** Normalised length of a quote, the measure `MIN_MODEL_QUOTE_CHARS` applies to. */
export const quoteLength = (quote: string): number => normaliseQuoteText(quote).length;
