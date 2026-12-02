/**
 * First-load script: everything that is not 3D. Small, dependency-free, and
 * safe to lose — the page is complete HTML without it.
 */
import { phaseAt, within, type PhaseKey } from './timeline.ts';

const root = document.documentElement;
const $ = <T extends Element = HTMLElement>(s: string, p: ParentNode = document) => p.querySelector<T>(s);
const $$ = <T extends Element = HTMLElement>(s: string, p: ParentNode = document) => [...p.querySelectorAll<T>(s)];
const live = () => root.dataset.mode === 'live';
const motion = root.classList.contains('motion');
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const head = $('.site-head')!;

/* ------------------------------------------------------------------ Hero: the scan */
interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
function heroScan() {
  const fig = $('[data-scan]');
  const frame = $('[data-frame]', fig ?? undefined);
  const dataEl = $('#scan-data');
  if (!fig || !frame || !dataEl) return;
  const data = JSON.parse(dataEl.textContent || '{}') as { w: number; h: number; production: string; scanned: string };
  const layer = (k: string) => $<HTMLCanvasElement>(`canvas[data-layer="${k}"]`, frame)!;
  // Two canvases: the preview, darkened with every difference lit (composited once, here), and production.
  const canvases = { preview: layer('preview'), production: layer('production') };
  const prod = $('[data-prod]', frame)!,
    beam = $('[data-beam]', frame)!;
  const xOut = $('[data-scan-x]', fig);
  const range = $<HTMLInputElement>('[data-scan-range]', fig);
  const boxes = $$('[data-rbox]', frame),
    tags = $$('[data-stag]', frame);
  const pageBox = (el: HTMLElement) => {
    const [x, y, w, h] = (el.dataset.box ?? '0,0,0,0').split(',').map(Number) as [number, number, number, number];
    return { x, y, w, h };
  };
  const regions = boxes.map((el) => ({ el, id: el.dataset.rbox!, p: pageBox(el), r: { x: 0, y: 0, w: 0, h: 0 } as Rect, on: false }));
  const labels = tags.map((el) => ({ el, id: el.dataset.stag!, p: pageBox(el), r: { x: 0, y: 0, w: 0, h: 0 } as Rect, on: false }));

  let crop = { x: 0, y: 0, w: data.w, h: data.h };
  let fw = 0,
    fh = 0,
    s = 1;
  type Img = 'preview' | 'production';
  const bitmaps: Partial<Record<Img, ImageBitmap>> = {};
  const blobs: Partial<Record<Img, Blob>> = {};
  const src: Record<Img, string> = { preview: data.scanned, production: data.production };
  // Crop and resize happen while decoding, off the main thread; drawing is then a 1:1 copy.
  const paint = async (k: Img) => {
    const c = canvases[k],
      blob = blobs[k];
    if (!blob || !fw) return;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(fw * dpr),
      h = Math.round(fh * dpr);
    try {
      const bmp = await createImageBitmap(blob, crop.x, crop.y, crop.w, crop.h, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
      bitmaps[k]?.close();
      bitmaps[k] = bmp;
      c.width = w;
      c.height = h;
      c.style.width = fw + 'px';
      c.style.height = fh + 'px';
      c.getContext('2d')?.drawImage(bmp, 0, 0);
    } catch {
      /* the frame stays dark */
    }
  };

  // Tag layout: preferred spots around each region, first one that does not collide wins.
  const layout = () => {
    const placed: Rect[] = [];
    // Unintended first, the overlay (the one that breaks the page) before the rest.
    const rank = (t: (typeof labels)[number]) => (t.el.classList.contains('t-signal') ? 0 : 2) + (t.el.textContent?.includes('overlay') ? 0 : 1);
    const order = [...labels].sort((a, b) => rank(a) - rank(b));
    const M = 6,
      G = 12;
    const hits = (a: Rect) => placed.some((b) => a.x < b.x + b.w + 6 && a.x + a.w + 6 > b.x && a.y < b.y + b.h + 6 && a.y + a.h + 6 > b.y);
    const inside = (a: Rect) => a.x >= M && a.y >= M && a.x + a.w <= fw - M && a.y + a.h <= fh - M;
    for (const t of order) {
      const r = t.r;
      const w = t.el.offsetWidth,
        h = t.el.offsetHeight;
      const xs = r.w > fw * 0.4 ? [r.x + 10, r.x + r.w / 2 - w / 2, r.x + r.w - w - 10] : [r.x, r.x + r.w - w];
      const cands: (Rect & { side: string })[] = [];
      for (const x of xs) cands.push({ x, y: r.y - h - G, w, h, side: 'above' });
      for (const x of xs) cands.push({ x, y: r.y + r.h + G, w, h, side: 'below' });
      cands.push({ x: r.x + r.w + G, y: r.y, w, h, side: 'right' }, { x: r.x - w - G, y: r.y, w, h, side: 'left' }, { x: r.x + 8, y: r.y + 8, w, h, side: 'in' });
      const clampIn = (c: Rect & { side: string }) => ({ ...c, x: Math.min(fw - M - c.w, Math.max(M, c.x)) });
      const pick = cands.map(clampIn).find((c) => inside(c) && !hits(c));
      t.el.style.visibility = pick ? '' : 'hidden';
      if (!pick) continue;
      placed.push(pick);
      t.el.style.transform = `translate(${pick.x.toFixed(1)}px, ${pick.y.toFixed(1)}px)`;
      // A leader from the tag to the edge of its region.
      const lx = Math.min(w - 10, Math.max(10, r.x + Math.min(r.w, 40) / 2 - pick.x));
      const set = (lt: string, lh: number) => {
        t.el.style.setProperty('--lx', lx.toFixed(1) + 'px');
        t.el.style.setProperty('--lt', lt);
        t.el.style.setProperty('--lh', Math.max(0, lh).toFixed(1) + 'px');
      };
      if (pick.side === 'above') set('100%', r.y - (pick.y + h));
      else if (pick.side === 'below') set(`${-(pick.y - (r.y + r.h))}px`, pick.y - (r.y + r.h));
      else set('100%', 0);
    }
  };

  const measure = () => {
    // Same breakpoint as the CSS that sets the frame's aspect ratio, so nothing moves when this runs.
    const narrow = matchMedia('(max-width: 700px)').matches;
    const c = ((narrow ? fig.dataset.cropNarrow : fig.dataset.crop) ?? `0,0,${data.w},${data.h}`).split(',').map(Number) as [number, number, number, number];
    crop = { x: c[0], y: c[1], w: c[2], h: c[3] };
    fw = frame.clientWidth;
    fh = frame.clientHeight;
    s = fw / crop.w;
    const toFrame = (p: { x: number; y: number; w: number; h: number }): Rect => ({ x: (p.x - crop.x) * s, y: (p.y - crop.y) * s, w: p.w * s, h: p.h * s });
    // Outlines snap to device pixels, so a 1.5px border stays a crisp 3 device pixels at 2x.
    const dp = Math.min(devicePixelRatio || 1, 3);
    const px = (v: number) => Math.round(v * dp) / dp + 'px';
    for (const r of regions) {
      r.r = toFrame(r.p);
      Object.assign(r.el.style, { left: px(r.r.x), top: px(r.r.y), width: px(r.r.w), height: px(Math.min(r.r.h, fh - r.r.y)) });
    }
    for (const t of labels) t.r = toFrame(t.p);
    // Tags that fall outside a narrow crop are not shown.
    for (const t of labels) t.el.hidden = t.r.x + t.r.w < 0 || t.r.x > fw;
    for (const r of regions) r.el.hidden = r.r.x + r.r.w < 0 || r.r.x > fw;
    layout();
    void paint('preview');
    void paint('production');
    place(u, true);
  };

  // u: beam position, 0…1 across the frame.
  let u = motion ? 0.4 : 0.8;
  let shown = -1;
  const toggles = (v: number, force = false) => {
    const X = v * fw;
    const px = Math.round(crop.x + v * crop.w);
    if (xOut && (force || Math.abs(px - shown) >= 4)) {
      shown = px;
      xOut.textContent = `x ${String(px).padStart(4, '0')} px`;
    }
    for (const r of [...regions, ...labels]) {
      const on = X >= r.r.x + Math.min(r.r.w * 0.5, 40);
      if (on !== r.on || force) {
        r.on = on;
        r.el.classList.toggle('on', on);
      }
    }
  };
  const place = (v: number, force = false) => {
    u = clamp01(v);
    const X = u * fw;
    prod.style.transform = `translate3d(${X.toFixed(1)}px,0,0)`;
    canvases.production.style.transform = `translate3d(${(-X).toFixed(1)}px,0,0)`;
    beam.style.transform = `translate3d(${X.toFixed(1)}px,0,0)`;
    toggles(u, force);
  };

  // Auto sweep: u = 0.5 − 0.47 cos θ. It runs as Web Animations on the compositor, so it costs the main
  // thread nothing; a 10 Hz timer reads the animation's clock to light the tags the line has passed.
  const T = 7000,
    TAU = Math.PI * 2;
  const uAt = (th: number) => 0.5 - 0.47 * Math.cos(th);
  let theta = Math.acos((0.5 - u) / 0.47); // moving right at the start
  let anims: Animation[] = [],
    timer = 0,
    visible = true,
    started = false,
    hold = 0,
    holdTimer = 0;
  const thetaNow = () => {
    const t = Number(anims[0]?.currentTime ?? 0);
    return theta + (t / T) * TAU;
  };
  const stopAuto = () => {
    if (!anims.length) return;
    const th = thetaNow();
    theta = th % TAU;
    place(uAt(theta));
    for (const a of anims) a.cancel();
    anims = [];
    clearInterval(timer);
  };
  const startAuto = () => {
    if (!motion || !started || anims.length || !visible || document.hidden || performance.now() < hold) return;
    const N = 64;
    const opts: KeyframeAnimationOptions = { duration: T, iterations: Infinity, easing: 'linear' };
    const kf = (f: (X: number) => string) => Array.from({ length: N + 1 }, (_, i) => ({ transform: f(uAt(theta + (i / N) * TAU) * fw) }));
    const t = (x: number) => `translate3d(${x.toFixed(1)}px,0,0)`;
    anims = [
      prod.animate(kf(t), opts),
      canvases.production.animate(
        kf((X) => t(-X)),
        opts,
      ),
      beam.animate(kf(t), opts),
    ];
    timer = window.setInterval(() => toggles(uAt(thetaNow())), 100);
  };
  const resume = (delay: number) => {
    // Continue from where the reader left the line, in the direction it was heading.
    const c = Math.min(1, Math.max(-1, (0.5 - u) / 0.47));
    const a0 = Math.acos(c);
    theta = Math.sin(theta) >= 0 ? a0 : TAU - a0;
    hold = performance.now() + delay;
    clearTimeout(holdTimer);
    holdTimer = window.setTimeout(startAuto, delay + 20);
  };
  // Pointer follow (only while the reader is over the frame), drag on touch, the range input.
  let target: number | null = null,
    raf = 0,
    drag: number | null = null;
  const follow = () => {
    raf = 0;
    if (target === null) return;
    place(u + (target - u) * 0.18);
    if (Math.abs(target - u) > 0.0005) raf = requestAnimationFrame(follow);
  };
  const toU = (e: PointerEvent) => {
    const r = frame.getBoundingClientRect();
    return clamp01((e.clientX - r.left) / r.width);
  };
  frame.addEventListener('pointermove', (e) => {
    if (drag !== null && e.pointerId === drag) {
      place(toU(e));
      return;
    }
    if (e.pointerType !== 'mouse' || !started) return;
    stopAuto();
    clearTimeout(holdTimer);
    target = toU(e);
    if (!raf) raf = requestAnimationFrame(follow);
  });
  frame.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && target !== null) {
      target = null;
      resume(700);
    }
  });
  frame.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    stopAuto();
    clearTimeout(holdTimer);
    drag = e.pointerId;
    place(toU(e));
  });
  const end = () => {
    if (drag !== null) {
      drag = null;
      resume(2500);
    }
  };
  frame.addEventListener('pointerup', end);
  frame.addEventListener('pointercancel', end);
  range?.addEventListener('input', () => {
    stopAuto();
    target = null;
    place(Number(range.value) / 100);
    resume(6000);
  });
  const pauseIfHidden = () => {
    if (!visible || document.hidden) stopAuto();
    else startAuto();
  };
  new IntersectionObserver((es) => {
    visible = es.some((e) => e.isIntersecting);
    pauseIfHidden();
  }).observe(frame);
  document.addEventListener('visibilitychange', pauseIfHidden);

  // Screenshots are decoded off the main thread and drawn into canvases: the H1 stays the largest paint.
  // Uploads to the GPU wait until the page's first second is over: the browser tears down the
  // initial blank document's compositor at about 1 s and blocks the main thread while the GPU drains.
  const settle = () => new Promise<void>((r) => setTimeout(r, Math.max(0, 1150 - performance.now())));
  const load = async (k: Img) => {
    try {
      blobs[k] = await (await fetch(src[k])).blob();
      await settle();
      await paint(k);
    } catch {
      /* the frame stays dark */
    }
  };
  void Promise.all((['preview', 'production'] as const).map(load)).then(() => {
    layout();
    started = true;
    fig.dataset.ready = '';
    startAuto();
  });
  measure();
  document.fonts?.ready.then(() => {
    layout();
    toggles(u, true);
  });
  let rq = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(rq);
    rq = requestAnimationFrame(() => {
      const was = anims.length > 0;
      stopAuto();
      measure();
      if (was) startAuto();
    });
  }).observe(fig);
  (window as unknown as { __scan: unknown }).__scan = {
    place,
    get u() {
      return u;
    },
  };
}
heroScan();

// The review comment shows its first screen; the rest opens in place (no scroll box inside the page).
for (const b of $$<HTMLButtonElement>('[data-comment-more]')) {
  b.addEventListener('click', () => {
    const c = b.closest('.comment')!;
    const open = !c.classList.contains('open');
    c.classList.toggle('open', open);
    b.setAttribute('aria-expanded', String(open));
    b.textContent = open ? 'Show less' : 'Show the whole comment';
    if (!open) c.scrollIntoView({ block: 'nearest' });
  });
}

/* ------------------------------------------------------------------ Header, chapters, capture rail */
const ticks = $('.ticks i');
const chapters = $$('[data-chapter]');
const links = $$<HTMLAnchorElement>('.ticker a[data-ch]');
const mini = $('[data-ch-name]');
const pin = $('[data-pin]');
const railItems = $$('.rail-item');
const railBtns = $$<HTMLButtonElement>('.rail-btn');
const mobCap = $('[data-mob-cap]');
const caps = JSON.parse($('#phase-caps')?.textContent || '[]') as { key: string; title: string; line: string }[];
let sceneDrives = false;
let activePhase = '';
/** The rail is drawn from the same progress value as the scene (the scene calls this once it runs). */
function setRail(p: number) {
  for (const li of railItems) li.style.setProperty('--k', within(p, li.dataset.key as PhaseKey).toFixed(3));
  const ph = phaseAt(p).key;
  if (ph === activePhase) return;
  activePhase = ph;
  for (const li of railItems) li.dataset.on = String(li.dataset.key === ph);
  for (const b of railBtns) b.setAttribute('aria-expanded', String(b.dataset.jump === ph));
  const c = caps.find((x) => x.key === ph);
  if (mobCap && c) mobCap.innerHTML = `<h3>${escape(c.title)}</h3><p>${escape(c.line)}</p>`;
}
(window as unknown as { __rail: typeof setRail }).__rail = (p: number) => {
  sceneDrives = true;
  setRail(p);
};
const pinSpan = () => {
  if (!pin) return null;
  const top = pin.getBoundingClientRect().top + scrollY - head.offsetHeight;
  return { top, span: Math.max(1, pin.offsetHeight - (innerHeight - head.offsetHeight)) };
};

let queued = false;
function onScroll() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    const max = document.documentElement.scrollHeight - innerHeight;
    const p = max > 0 ? clamp01(scrollY / max) : 0;
    ticks?.style.setProperty('--p', p.toFixed(4));
    head.style.setProperty('--p', p.toFixed(4));
    let current: HTMLElement | null = null;
    for (const c of chapters) if (c.getBoundingClientRect().top <= innerHeight * 0.4) current = c;
    for (const a of links) a.setAttribute('aria-current', String(a.dataset.ch === current?.id));
    if (mini) mini.textContent = current ? current.id : 'overview';
    if (!sceneDrives && pin) {
      const s = pinSpan()!;
      setRail(clamp01((scrollY - s.top) / s.span));
    }
    flight();
  });
}
addEventListener('scroll', onScroll, { passive: true });
addEventListener('resize', onScroll);

// Each rail step scrolls the pinned sequence to its moment (native scroll; the scene follows).
for (const b of railBtns) {
  b.addEventListener('click', () => {
    const s = pinSpan();
    if (!s || !pin || getComputedStyle($('.pin-inner', pin)!).position !== 'sticky') {
      setRail(Number(b.dataset.at ?? 0));
      return;
    }
    setRail(Number(b.dataset.at ?? 0));
    scrollTo({ top: s.top + s.span * Number(b.dataset.at ?? 0), behavior: motion ? 'smooth' : 'auto' });
  });
}

// ---- Navigation sheet (below 900px).
const sheet = $<HTMLDialogElement>('#sheet');
$('[data-menu-open]')?.addEventListener('click', () => sheet?.showModal());
$('[data-menu-close]')?.addEventListener('click', () => sheet?.close());
for (const a of $$('a', sheet ?? undefined)) a.addEventListener('click', () => sheet?.close());

// ---- Install tabs (WAI-ARIA tabs: arrows, Home and End move between them). Without this script every panel shows.
{
  const root = $<HTMLElement>('[data-install]');
  const list = root?.querySelector<HTMLElement>('[role="tablist"]');
  const tabs = list ? $$<HTMLButtonElement>('[role="tab"]', list) : [];
  if (root && list && tabs.length) {
    const panelOf = (t: HTMLButtonElement) => document.getElementById(t.getAttribute('aria-controls') ?? '');
    const select = (t: HTMLButtonElement, focus: boolean) => {
      for (const o of tabs) {
        const on = o === t;
        o.setAttribute('aria-selected', String(on));
        o.tabIndex = on ? 0 : -1;
        const p = panelOf(o);
        if (p) p.hidden = !on;
      }
      if (focus) t.focus();
    };
    list.hidden = false;
    root.setAttribute('data-install-tabs', '');
    // A link to a panel (#panel-team from "Self-host it") opens its tab.
    const fromHash = () => tabs.find((t) => '#' + t.getAttribute('aria-controls') === location.hash);
    select(fromHash() ?? tabs[0]!, false);
    // A panel is hidden until its tab is chosen, so the browser cannot scroll to it on its own: open it and scroll.
    const open = (t: HTMLButtonElement) => {
      select(t, false);
      document.getElementById(t.getAttribute('aria-controls') ?? '')?.scrollIntoView({ block: 'start' });
    };
    addEventListener('hashchange', () => {
      const t = fromHash();
      if (t) open(t);
    });
    // Clicking a link to the hash already in the address fires no hashchange.
    document.addEventListener('click', (e) => {
      const a = (e.target as Element | null)?.closest?.('a[href^="#panel-"]');
      const t = a && tabs.find((x) => '#' + x.getAttribute('aria-controls') === a.getAttribute('href'));
      if (t && a.getAttribute('href') === location.hash) {
        e.preventDefault();
        open(t);
      }
    });
    if (fromHash()) requestAnimationFrame(() => open(fromHash()!));
    for (const t of tabs) {
      t.addEventListener('click', () => select(t, false));
      t.addEventListener('keydown', (e) => {
        const i = tabs.indexOf(t);
        const to =
          e.key === 'ArrowRight'
            ? tabs[(i + 1) % tabs.length]
            : e.key === 'ArrowLeft'
              ? tabs[(i - 1 + tabs.length) % tabs.length]
              : e.key === 'Home'
                ? tabs[0]
                : e.key === 'End'
                  ? tabs[tabs.length - 1]
                  : undefined;
        if (to) {
          e.preventDefault();
          select(to, true);
        }
      });
    }
  }
}

// ---- Copy buttons.
for (const b of $$<HTMLButtonElement>('[data-copy]')) {
  b.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy ?? '');
      b.textContent = 'Copied';
      b.dataset.done = '';
    } catch {
      b.textContent = 'Select';
    }
    setTimeout(() => {
      b.textContent = 'Copy';
      delete b.dataset.done;
    }, 1600);
  });
}

// ---- Line reveals.
if (motion && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver(
    (es) => {
      for (const e of es)
        if (e.isIntersecting || e.boundingClientRect.top < 0) {
          e.target.classList.add('in');
          io.unobserve(e.target);
        }
    },
    { rootMargin: '0px 0px -10% 0px' },
  );
  for (const el of $$('.reveal')) io.observe(el);
} else for (const el of $$('.reveal')) el.classList.add('in');

// ---- Intent threads: a hairline from each underlined phrase to the item it became.
const intent = $('[data-intent]');
const svg = $<SVGSVGElement>('.threads', intent ?? undefined);
function drawThreads() {
  if (!intent || !svg) return;
  if (getComputedStyle(svg).display === 'none') return;
  const box = intent.getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
  let html = '';
  $$('mark[data-ref]', intent).forEach((m, i) => {
    const li = $(`li[data-item="${m.dataset.ref}"]`, intent);
    if (!li) return;
    const rects = m.getClientRects();
    const lastR = rects[rects.length - 1];
    const to = li.getBoundingClientRect();
    if (!lastR) return;
    const x1 = lastR.right - box.left + 4,
      y1 = lastR.bottom - box.top - 6,
      x2 = to.left - box.left - 10,
      y2 = to.top - box.top + to.height / 2;
    const mid = Math.max(x1 + 24, x2 - 50 - i * 12);
    html += `<path pathLength="1" style="--i:${i}" d="M${x1} ${y1} H${mid} V${y2} H${x2}"/><circle cx="${x2}" cy="${y2}" r="2.5" style="--i:${i}"/>`;
  });
  svg.innerHTML = html;
}
if (intent && svg) {
  const style = document.createElement('style');
  style.textContent = `html.motion .threads path{stroke-dasharray:1;stroke-dashoffset:1;transition:stroke-dashoffset 900ms cubic-bezier(.2,.8,.2,1);transition-delay:calc(var(--i)*140ms)}html.motion .threads circle{opacity:0;transition:opacity 200ms linear;transition-delay:calc(800ms + var(--i)*140ms)}html.motion .intent.drawn .threads path{stroke-dashoffset:0}html.motion .intent.drawn .threads circle{opacity:1}`;
  document.head.append(style);
  new IntersectionObserver(
    (es, io) => {
      if (es.some((e) => e.isIntersecting)) {
        io.disconnect();
        drawThreads();
        document.fonts?.ready.then(drawThreads);
      }
    },
    { rootMargin: '600px 0px' },
  ).observe(intent);
  addEventListener('resize', drawThreads);
  new IntersectionObserver(
    (es, io) => {
      if (es.some((e) => e.isIntersecting)) {
        intent.classList.add('drawn');
        io.disconnect();
      }
    },
    { threshold: 0.3 },
  ).observe(intent);
}

// ---- Capture: table view, and the finding buttons.
const capture = $('#capture');
for (const b of $$<HTMLButtonElement>('[data-view-toggle]')) {
  b.addEventListener('click', () => {
    if (!capture) return;
    const table = capture.dataset.view !== 'table';
    const y = capture.getBoundingClientRect().top + scrollY;
    if (table) capture.dataset.view = 'table';
    else delete capture.dataset.view;
    for (const o of $$('[data-view-toggle]')) o.setAttribute('aria-pressed', String(table));
    scrollTo({ top: y + ($('.ch-head', capture)?.offsetHeight ?? 0), behavior: 'auto' });
    dispatchEvent(new Event('resize'));
    (table ? $<HTMLElement>('.capture-table [data-view-toggle]') : $<HTMLElement>('.rail [data-view-toggle]'))?.focus({ preventScroll: true });
  });
}
const readout = $('#readout');
for (const b of $$<HTMLButtonElement>('[data-diff]')) {
  const show = () => {
    if (readout) readout.textContent = b.dataset.text ?? '';
    document.dispatchEvent(new CustomEvent('yo:diff', { detail: { id: b.dataset.diff, plate: b.dataset.plate } }));
  };
  b.addEventListener('focus', show);
  b.addEventListener('mouseenter', show);
  b.addEventListener('click', () => {
    for (const o of $$('[data-diff]')) o.setAttribute('aria-pressed', String(o === b));
    show();
  });
}

// ---- Trays and the report: selecting a finding marks where it is on the preview.
function wireFindings(scope: HTMLElement | null, buttons: HTMLElement[], idOf: (b: HTMLElement) => string, detail?: HTMLElement | null) {
  if (!scope) return;
  const mark = (id: string | null, sticky = false) => {
    for (const h of $$('[data-hl]', scope)) h.classList.toggle('on', h.dataset.hl === id);
    if (sticky) for (const b of buttons) b.setAttribute('aria-pressed', String(idOf(b) === id));
  };
  let pinned: string | null = null;
  for (const b of buttons) {
    const id = idOf(b);
    const say = () => {
      if (detail) detail.innerHTML = `<b>${id}</b> · ${escape(b.dataset.text ?? '')} <span>${escape(b.dataset.why ?? '')}</span>`;
    };
    b.addEventListener('mouseenter', () => {
      mark(id);
      say();
    });
    b.addEventListener('focus', () => {
      mark(id);
      say();
    });
    b.addEventListener('mouseleave', () => mark(pinned));
    b.addEventListener('blur', () => mark(pinned));
    b.addEventListener('click', () => {
      pinned = pinned === id ? null : id;
      mark(pinned, true);
      say();
    });
  }
}
const trays = $('[data-trays]');
wireFindings(trays, $$('[data-pin-id]', trays ?? undefined), (b) => b.dataset.pinId!, $('[data-pin-detail]'));
const report = $('[data-report]');
wireFindings(report, $$('[data-f-btn]', report ?? undefined), (b) => b.dataset.fBtn!);

// ---- Classify: the pins left on the page by the live capture fly into their trays as the chapter scrolls in.
const slab = trays ? $('[data-slab]', trays) : null;
const pins = trays ? $$('[data-pin-id]', trays) : [];
let homes: { el: HTMLElement; dx: number; dy: number }[] | null = null;
function measureHomes() {
  if (!slab || !motion) return;
  for (const b of pins) b.style.transform = '';
  const s = slab.getBoundingClientRect();
  homes = pins.map((b) => {
    const r = b.getBoundingClientRect();
    return { el: b, dx: s.left + s.width * +b.dataset.x! - (r.left + r.width / 2), dy: s.top + s.height * +b.dataset.y! - (r.top + r.height / 2) };
  });
}
let flightOn = false;
let pinsAtRest = false;
function flight() {
  if (!homes || !trays || !flightOn) return;
  // The flight continues the live capture; with the stills (reduced motion, no GPU) the pins rest in their trays,
  // where nothing moves them over one another.
  if (!live()) {
    if (!pinsAtRest) for (const h of homes) h.el.style.transform = '';
    pinsAtRest = true;
    return;
  }
  pinsAtRest = false;
  const r = trays.getBoundingClientRect();
  const q = clamp01((innerHeight * 0.95 - r.top) / (innerHeight * 0.6));
  const n = homes.length;
  homes.forEach((h, i) => {
    const k = clamp01((q - (i / n) * 0.35) / 0.65);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    const lift = Math.sin(Math.PI * e) * 46;
    h.el.style.transform = e >= 1 ? '' : `translate3d(${(h.dx * (1 - e)).toFixed(1)}px, ${(h.dy * (1 - e) - lift).toFixed(1)}px, 0) scale(${(0.82 + 0.18 * e).toFixed(3)})`;
  });
}
if (trays && slab && motion && 'IntersectionObserver' in window) {
  new IntersectionObserver(
    (es) => {
      const near = es.some((e) => e.isIntersecting);
      if (near && !flightOn) {
        flightOn = true;
        measureHomes();
        flight();
      } else if (!near) flightOn = false;
    },
    { rootMargin: '60% 0px' },
  ).observe(trays);
  addEventListener('resize', () => {
    if (flightOn) {
      measureHomes();
      flight();
    }
  });
}

// ---- Boundary walk: the step buttons are the keyboard path; scroll moves the same index.
const walk = $('[data-walk]');
if (walk) {
  const steps = JSON.parse($('#steps-data')!.textContent || '[]') as { t: string; d: string }[];
  const buttons = $$<HTMLButtonElement>('[data-step]', walk);
  const note = $('[data-step-note]', walk)!;
  let atStep = 0;
  const set = (i: number, from: 'user' | 'scroll') => {
    if (i === atStep && from === 'scroll') return;
    atStep = i;
    buttons.forEach((b, k) => b.setAttribute('aria-current', k === i ? 'step' : 'false'));
    note.innerHTML = `<b>${steps[i]!.t}.</b> ${steps[i]!.d}`;
    if (from === 'user') document.dispatchEvent(new CustomEvent('yo:step', { detail: { i } }));
  };
  buttons.forEach((b, i) => b.addEventListener('click', () => set(i, 'user')));
  document.addEventListener('yo:step-scroll', (e) => set((e as CustomEvent<{ i: number }>).detail.i, 'scroll'));
}

// ---- Evidence Mode: only present when a real review of this site was supplied at build.
const evToggle = $<HTMLButtonElement>('[data-evidence-toggle]');
const evData = $('#self-review');
if (evToggle && evData) {
  const data = JSON.parse(evData.textContent || '{}') as {
    pr: { number: number };
    findings: { id: string; classification: string; category: string; summary: string; anchor?: string; url?: string }[];
  };
  let layer: HTMLElement | null = null;
  evToggle.addEventListener('click', () => {
    const on = evToggle.getAttribute('aria-pressed') !== 'true';
    evToggle.setAttribute('aria-pressed', String(on));
    root.dataset.evidence = on ? 'on' : 'off';
    layer?.remove();
    layer = null;
    if (!on) return;
    layer = document.createElement('div');
    const list = document.createElement('aside');
    list.className = 'ev-sheet';
    list.setAttribute('aria-label', 'Findings from the review of this site');
    list.innerHTML = `<p class="label">Findings · PR #${data.pr.number}</p><ul>${data.findings.map((f) => `<li><span class="mono">${escape(f.id)} · ${escape(f.classification.replace(/_/g, ' '))} · ${escape(f.category)}</span><br>${escape(f.summary)}</li>`).join('')}</ul>`;
    layer.append(list);
    for (const f of data.findings) {
      const target = f.anchor ? $(f.anchor) : null;
      if (!target) continue;
      const r = target.getBoundingClientRect();
      const o = document.createElement('div');
      o.className = 'ev-outline';
      o.style.cssText = `left:${r.left + scrollX}px;top:${r.top + scrollY}px;width:${r.width}px;height:${r.height}px`;
      o.innerHTML = `<a href="${escape(f.url ?? '#')}">${escape(f.id)} · ${escape(f.classification.replace(/_/g, ' '))} · ${escape(f.category)}</a>`;
      layer.append(o);
    }
    document.body.append(layer);
  });
}

onScroll();

// ---- The scenes: loaded after first paint, when idle, only on the live path.
/**
 * A software rasteriser (no GPU: some VMs, remote desktops, CI runners) would draw the scenes on the main thread
 * and freeze the page for seconds; the stills say the same thing. Decided before the scene code (three.js) is even
 * fetched, so such a visitor never pays for it. `?gl=force` keeps the scenes (tests, the curious).
 */
function softwareGl(): boolean {
  if (new URLSearchParams(location.search).get('gl') === 'force') return false;
  const c = document.createElement('canvas').getContext('webgl2');
  if (!c) return false; // no WebGL2 at all: the scene module reports that and the stills are used
  const info = c.getExtension('WEBGL_debug_renderer_info');
  const renderer = info ? String(c.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  c.getExtension('WEBGL_lose_context')?.loseContext();
  return /swiftshader|llvmpipe|softpipe|software/i.test(renderer);
}

function startScenes() {
  if (!live()) return;
  if (softwareGl()) {
    root.dataset.mode = 'stills';
    dispatchEvent(new Event('resize'));
    return;
  }
  const idle = (window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 200));
  const go = () =>
    idle(
      () => {
        import('./scene/index.ts')
          .then((m) => m.start())
          .catch((err) => {
            console.warn('[yomorai] scenes unavailable, using stills', err);
            root.dataset.mode = 'stills';
            dispatchEvent(new Event('resize'));
          });
      },
      { timeout: 1500 },
    );
  const stages = $$('[data-stage]');
  const io = new IntersectionObserver(
    (es) => {
      if (!es.some((e) => e.isIntersecting)) return;
      io.disconnect();
      go();
    },
    { rootMargin: '150% 0px' },
  );
  for (const s of stages) io.observe(s);
}
// On narrow screens the scenes wait for the reader's first gesture, so the first load stays light.
function whenReady() {
  if (!matchMedia('(max-width: 699px)').matches) {
    setTimeout(startScenes, 600);
    return;
  }
  const go = () => {
    for (const e of ['scroll', 'pointerdown', 'touchstart', 'keydown'] as const) removeEventListener(e, go);
    startScenes();
  };
  for (const e of ['scroll', 'pointerdown', 'touchstart', 'keydown'] as const) addEventListener(e, go, { passive: true, once: true });
}
if (document.readyState === 'complete') whenReady();
else addEventListener('load', whenReady, { once: true });
