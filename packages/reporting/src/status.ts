/**
 * GH-006: the consolidated pull-request comment (the same marker as the
 * report, so it is one comment) while a review has no report yet: waiting for
 * approval, then queued or running once approved. The finished report replaces
 * it.
 *
 * The waiting comment carries a task-list checkbox bound to the full head
 * SHA. Ticking it is an approval command by whoever ticked it, validated
 * exactly like `/yomorai approve <sha>`; `tickedApproval` recognises the
 * tick from the comment's previous and current body.
 */
import type { ReviewState } from '@yomorai/schemas';
import { code, link, md, reviewLink, type LinkOptions } from './markdown.ts';
import { shortSha } from './model.ts';

export interface StatusCommentInput extends LinkOptions {
  state: ReviewState;
  headSha: string;
  reviewId: string;
  /** Who approved (state `queued` or `running`). */
  approver?: string | null;
  /** `policy` when the trust policy approved it (AUTHZ-009). */
  channel?: string | null;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The task-list line that approves `headSha` when ticked. The hidden comment binds it to the full SHA. */
export function approvalCheckboxLine(headSha: string, checked = false): string {
  return `- [${checked ? 'x' : ' '}] Approve and run the review of ${code(shortSha(headSha))} <!-- yomorai:approve:${headSha} -->`;
}

const CHECKBOX = /^\s*[-*+]\s+\[( |x|X)\]\s+Approve and run the review of `[0-9a-f]{7}`\s*<!-- yomorai:approve:([0-9a-f]{40}) -->\s*$/;

/** The approval checkboxes in a comment body: full SHA -> ticked. */
function checkboxes(body: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const line of body.split(/\r?\n/, 400)) {
    const m = CHECKBOX.exec(line);
    if (m) out.set(m[2]!, m[1] !== ' ');
  }
  return out;
}

/**
 * GH-006: the SHA whose approval checkbox went from unticked (in `previous`) to ticked (in `current`), or null.
 * Exactly one such transition counts; anything else (no box, several, a box added already ticked) is no command.
 */
export function tickedApproval(previous: string, current: string): string | null {
  const before = checkboxes(previous);
  const after = checkboxes(current);
  const ticked = [...after].filter(([sha, on]) => on && before.get(sha) === false).map(([sha]) => sha);
  return ticked.length === 1 && FULL_SHA.test(ticked[0]!) ? ticked[0]! : null;
}

/** Whether a review state is shown by the status comment (a review without a report that is still live). */
export const hasStatusComment = (state: ReviewState): boolean => state === 'pending_approval' || state === 'queued' || state === 'running';

/** The consolidated comment while the review has no report. */
export function renderStatusComment(input: StatusCommentInput): string {
  const sha7 = shortSha(input.headSha);
  const url = reviewLink(input.reviewId, input);
  const lines = ['## Yomorai review', ''];
  if (input.state === 'pending_approval') {
    lines.push(
      `**◌ Waiting for approval** — commit ${code(sha7)} has not been reviewed. Someone with permission to approve must approve this exact commit before any page is opened.`,
      '',
      'To approve, do one of the following:',
      '',
      approvalCheckboxLine(input.headSha),
      url ? `- ${link('Approve in the dashboard', url)}` : '- Approve in the dashboard (no dashboard URL is configured for this deployment).',
      `- Comment ${code('/yomorai approve ' + sha7)} on this pull request.`,
      '',
      `The approval covers this commit only (${code(input.headSha, 64)}). A new commit needs a new approval.`,
    );
  } else {
    const by = input.channel === 'policy' ? 'by the repository trust policy' : input.approver ? 'by ' + md(input.approver, 60) : '';
    const what = input.state === 'running' ? 'is running' : 'is queued';
    lines.push(
      `**◌ Review ${input.state === 'running' ? 'running' : 'queued'}** — commit ${code(sha7)} was approved${by ? ' ' + by : ''} and ${what}. The results replace this comment when the review finishes.`,
    );
    if (url) lines.push('', link('Follow the review in the dashboard', url));
  }
  lines.push('', `Review ${code(input.reviewId, 64)}`);
  return lines.join('\n');
}
