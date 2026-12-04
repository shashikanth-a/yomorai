/// <reference lib="dom" />
/**
 * Functions evaluated inside the page. They are serialised by the browser
 * driver, so each must be self-contained: no imports, no closures.
 * They only read the page; nothing is written to the DOM except the
 * animation-disabling style sheet.
 */

/** Style sheet that removes motion so two captures of the same state are identical (BROWSER-003). */
export const NO_MOTION_CSS = [
  '*, *::before, *::after {',
  '  animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important;',
  '  transition-duration: 0s !important; transition-delay: 0s !important;',
  '  scroll-behavior: auto !important; caret-color: transparent !important;',
  '}',
].join('\n');

export interface RawDomSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  document: { width: number; height: number };
  nodes: {
    id: number;
    parent: number | null;
    depth: number;
    tag: string;
    attrs: Record<string, string>;
    text: string;
    box: { x: number; y: number; width: number; height: number } | null;
    visible: boolean;
    interactive: boolean;
    role: string | null;
    name: string | null;
    styles: Record<string, string>;
    path: string;
  }[];
  truncated: boolean;
}

/** Serialise the rendered DOM with geometry, semantics and a subset of computed style. */
export function collectDom(maxNodes: number): RawDomSnapshot {
  const KEEP_ATTRS = [
    'id',
    'class',
    'href',
    'src',
    'srcset',
    'alt',
    'title',
    'type',
    'name',
    'placeholder',
    'for',
    'role',
    'value',
    'disabled',
    'checked',
    'open',
    'hidden',
    'tabindex',
    'data-testid',
    'lang',
    'datetime',
  ];
  const STYLE_PROPS = [
    'display',
    'position',
    'color',
    'background-color',
    'font-family',
    'font-size',
    'font-weight',
    'line-height',
    'margin-top',
    'margin-right',
    'margin-bottom',
    'margin-left',
    'padding-top',
    'padding-right',
    'padding-bottom',
    'padding-left',
    'border-radius',
    'opacity',
    'z-index',
    'text-align',
  ];
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'BASE', 'TITLE']);
  const IMPLICIT: Record<string, string> = {
    A: 'link',
    BUTTON: 'button',
    NAV: 'navigation',
    MAIN: 'main',
    HEADER: 'banner',
    FOOTER: 'contentinfo',
    ASIDE: 'complementary',
    FORM: 'form',
    H1: 'heading',
    H2: 'heading',
    H3: 'heading',
    H4: 'heading',
    H5: 'heading',
    H6: 'heading',
    IMG: 'img',
    UL: 'list',
    OL: 'list',
    LI: 'listitem',
    TABLE: 'table',
    SELECT: 'combobox',
    TEXTAREA: 'textbox',
    DIALOG: 'dialog',
    SECTION: 'region',
    ARTICLE: 'article',
  };
  const INPUT_ROLES: Record<string, string> = {
    checkbox: 'checkbox',
    radio: 'radio',
    button: 'button',
    submit: 'button',
    reset: 'button',
    range: 'slider',
    search: 'searchbox',
    email: 'textbox',
    text: 'textbox',
    tel: 'textbox',
    url: 'textbox',
    password: 'textbox',
    number: 'spinbutton',
  };

  const textOf = (ids: string | null): string =>
    (ids ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

  const accessibleName = (el: Element): string | null => {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const t = textOf(labelledby);
      if (t) return t;
    }
    const label = el.getAttribute('aria-label');
    if (label && label.trim()) return label.trim();
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      const labels = el.labels
        ? Array.from(el.labels)
            .map((l) => (l.textContent ?? '').replace(/\s+/g, ' ').trim())
            .filter(Boolean)
        : [];
      if (labels.length) return labels.join(' ');
      if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type) && el.value) return el.value;
      const ph = el.getAttribute('placeholder');
      if (ph) return ph;
      return el.getAttribute('title');
    }
    if (el instanceof HTMLImageElement) return el.getAttribute('alt');
    const tag = el.tagName;
    if (tag === 'A' || tag === 'BUTTON' || /^H[1-6]$/.test(tag) || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'link' || tag === 'SUMMARY' || tag === 'LABEL') {
      const t = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t) return t.slice(0, 200);
      const img = el.querySelector('img[alt]');
      if (img) return img.getAttribute('alt');
      const title = el.getAttribute('title');
      return title && title.trim() ? title.trim() : '';
    }
    return el.getAttribute('title');
  };

  const roleOf = (el: Element): string | null => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0] ?? null;
    if (el instanceof HTMLInputElement) return INPUT_ROLES[el.type] ?? 'textbox';
    if (el.tagName === 'A' && !el.hasAttribute('href')) return null;
    return IMPLICIT[el.tagName] ?? null;
  };

  const isInteractive = (el: Element): boolean => {
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'hidden';
    if (tag === 'A') return el.hasAttribute('href');
    const role = el.getAttribute('role');
    if (role && ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'textbox', 'combobox', 'slider'].includes(role)) return true;
    const tabindex = el.getAttribute('tabindex');
    return tabindex !== null && tabindex !== '-1';
  };

  const nodes: RawDomSnapshot['nodes'] = [];
  let truncated = false;
  const walk = (el: Element, parent: number | null, depth: number, path: string): void => {
    if (SKIP.has(el.tagName)) return;
    if (nodes.length >= maxNodes) {
      truncated = true;
      return;
    }
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const hasBox = rect.width > 0 || rect.height > 0;
    const visible = hasBox && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && Number(cs.opacity) > 0.01;
    const attrs: Record<string, string> = {};
    for (const name of KEEP_ATTRS) {
      const v = el.getAttribute(name);
      if (v !== null) attrs[name] = v.length > 300 ? v.slice(0, 300) : v;
    }
    for (const a of Array.from(el.attributes)) if (a.name.startsWith('aria-')) attrs[a.name] = a.value.slice(0, 300);
    // Never record what a user typed into a password field.
    if (el instanceof HTMLInputElement && el.type === 'password') delete attrs.value;
    let own = '';
    for (const child of Array.from(el.childNodes)) if (child.nodeType === 3) own += child.textContent ?? '';
    const styles: Record<string, string> = {};
    for (const p of STYLE_PROPS) styles[p] = cs.getPropertyValue(p);
    const id = nodes.length;
    nodes.push({
      id,
      parent,
      depth,
      tag: el.tagName.toLowerCase(),
      attrs,
      text: own.replace(/\s+/g, ' ').trim().slice(0, 500),
      box: hasBox
        ? { x: Math.round((rect.left + scrollX) * 100) / 100, y: Math.round((rect.top + scrollY) * 100) / 100, width: Math.round(rect.width * 100) / 100, height: Math.round(rect.height * 100) / 100 }
        : null,
      visible,
      interactive: isInteractive(el),
      role: roleOf(el),
      name: accessibleName(el),
      styles,
      path,
    });
    const counts: Record<string, number> = {};
    for (const child of Array.from(el.children)) {
      const t = child.tagName.toLowerCase();
      counts[t] = (counts[t] ?? 0) + 1;
      walk(child, id, depth + 1, path + '/' + t + '[' + counts[t] + ']');
    }
  };
  if (document.body) walk(document.body, null, 0, 'body');
  const de = document.documentElement;
  return {
    url: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight },
    document: { width: Math.max(de.scrollWidth, de.clientWidth), height: Math.max(de.scrollHeight, de.clientHeight) },
    nodes,
    truncated,
  };
}

/** Describe the element that currently has focus, for the focus-order walk. */
export function describeFocus(): { role: string; name: string; tag: string; path: string } | null {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const segs: string[] = [];
  let cur: Element | null = el;
  while (cur && cur !== document.body) {
    const parent: Element | null = cur.parentElement;
    const tag = cur.tagName.toLowerCase();
    const index = parent
      ? Array.from(parent.children)
          .filter((c) => c.tagName === cur!.tagName)
          .indexOf(cur) + 1
      : 1;
    segs.unshift(tag + '[' + index + ']');
    cur = parent;
  }
  const label = el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.textContent ?? '';
  return {
    role: el.getAttribute('role') ?? el.tagName.toLowerCase(),
    name: label.replace(/\s+/g, ' ').trim().slice(0, 120),
    tag: el.tagName.toLowerCase(),
    path: 'body/' + segs.join('/'),
  };
}

/** True when a modal dialog is open and visible. */
export function dialogOpen(): boolean {
  const candidates = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'));
  return candidates.some((el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  });
}

/** Resource timing entries of the current document. */
export function collectResources(): { url: string; type: string; transferSize: number; startTime: number; duration: number; status?: number }[] {
  const out: { url: string; type: string; transferSize: number; startTime: number; duration: number; status?: number }[] = [];
  for (const e of performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]) {
    out.push({ url: e.name, type: 'document', transferSize: e.transferSize, startTime: e.startTime, duration: e.duration, status: (e as unknown as { responseStatus?: number }).responseStatus });
  }
  for (const e of performance.getEntriesByType('resource') as PerformanceResourceTiming[]) {
    out.push({ url: e.name, type: e.initiatorType, transferSize: e.transferSize, startTime: e.startTime, duration: e.duration, status: (e as unknown as { responseStatus?: number }).responseStatus });
  }
  return out;
}

/**
 * BROWSER-010: waits (at most `maxMs`) for the document's web fonts, then for a layout that holds for two
 * consecutive animation frames: the boxes of the page's elements, its size and its element count. A scripted
 * entrance or a late insertion moves them. Motion that never ends does not hold the capture to the bound:
 * elements an infinite animation (Web Animations, or CSS) runs on are left out of the layout, and a page whose
 * layout returns to a state it already passed through since it last grew or shrank is cycling (a spinner, a pulse
 * driven by script) and is settled. A page that keeps moving otherwise is captured when the time is up.
 */
export async function settleRender(maxMs: number): Promise<'held' | 'perpetual' | 'timeout'> {
  const deadline = performance.now() + maxMs;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  // A painted frame (true), or 250 ms without one (false). Only painted frames can show that a layout held: on a busy
  // machine frames arrive late, and two samples with no frame between them say nothing. A page that produces no frames
  // at all (in the background) misses twice in a row and is then sampled by the timer.
  const frame = () =>
    new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (painted: boolean) => {
        if (done) return;
        done = true;
        resolve(painted);
      };
      requestAnimationFrame(() => finish(true));
      setTimeout(() => finish(false), 250);
    });
  try {
    if (document.fonts) await Promise.race([document.fonts.ready, wait(maxMs)]);
  } catch {
    // A document without a font set is ready as far as fonts go.
  }
  /** Elements an infinite animation runs on: their boxes never hold, and nothing else depends on them settling. */
  const endless = (): Element[] => {
    const out: Element[] = [];
    try {
      for (const a of document.getAnimations ? document.getAnimations() : []) {
        const effect = a.effect as KeyframeEffect | null;
        if (a.playState === 'running' && effect?.target && effect.getComputedTiming().iterations === Infinity) out.push(effect.target);
      }
    } catch {
      // No animation list: every element counts.
    }
    return out;
  };
  const signature = (): { layout: string; shape: string } => {
    const root = document.documentElement;
    const skip = endless();
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    let h = (root.scrollWidth * 31 + root.scrollHeight) | 0;
    for (let i = 0; i < Math.min(all.length, 3000); i++) {
      const el = all[i]!;
      if (skip.length && skip.some((s) => s === el || s.contains(el))) continue;
      const r = el.getBoundingClientRect();
      h = (h * 31 + Math.round(r.x) * 7 + Math.round(r.y) * 13 + Math.round(r.width) * 17 + Math.round(r.height)) | 0;
    }
    return { layout: h + ':' + all.length, shape: root.scrollWidth + 'x' + root.scrollHeight + ':' + all.length };
  };
  let last = signature();
  /** Layouts passed through since the page last changed size or element count. */
  let seen = new Set<string>([last.layout]);
  let held = 0;
  let missed = 0;
  while (performance.now() < deadline) {
    if (await frame()) missed = 0;
    else if (++missed < 2) continue;
    const next = signature();
    if (next.layout === last.layout) {
      if (++held >= 2) return 'held';
      continue;
    }
    held = 0;
    if (next.shape !== last.shape) seen = new Set();
    else if (seen.has(next.layout) && seen.size >= 3) return 'perpetual';
    seen.add(next.layout);
    last = next;
  }
  return 'timeout';
}

/** Signs that a login needs a human (AUTH-003). Detection only; nothing is solved or bypassed. */
export function detectChallenge(): 'captcha' | 'mfa' | null {
  const frames = Array.from(document.querySelectorAll('iframe'));
  const captchaFrame = frames.some((f) =>
    /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|captcha/i.test((f.getAttribute('src') ?? '') + ' ' + (f.getAttribute('title') ?? '')),
  );
  if (captchaFrame || document.querySelector('.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]')) return 'captcha';
  const otp = document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="mfa" i], input[name*="totp" i], input[id*="otp" i], input[name*="verification" i]');
  if (otp) return 'mfa';
  const text = (document.body?.innerText ?? '').slice(0, 4000);
  if (/verification code|authenticator app|two-factor|2-step verification|one-time (pass)?code/i.test(text) && document.querySelector('input')) return 'mfa';
  return null;
}
