/**
 * The 3D island. One renderer and one canvas for every scene, drawn into the
 * rectangle of whichever stage is on screen. Loaded after first paint, only on
 * the live path. Scroll stays native: the capture timeline is scrubbed by
 * ScrollTrigger, pinning is `position: sticky` in CSS.
 */
import { Vector3, WebGLRenderer, type Camera } from 'three';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { Boundary } from './boundary.ts';
import { Capture, axLabels, counts, perfLabels, scan, PW } from './capture.ts';
import { Post } from './post.ts';

gsap.registerPlugin(ScrollTrigger);
const root = document.documentElement;
const studio = root.classList.contains('studio');
const $ = <T extends HTMLElement>(s: string, p: ParentNode = document) => p.querySelector<T>(s);

interface Tag {
  el: HTMLElement;
  at: (out: Vector3) => Vector3;
  show: () => number;
  prio: number;
  color: string;
  w: number;
  h: number;
  side?: 'r' | 'l';
}
const TONE: Record<string, string> = { unintended_change: '#FF4A1C', confirmed_regression: '#FF4A1C', intended_change: '#34E39A', environmental_difference: '#8FA3B8', inconclusive: '#F2B33D' };

function makeTag(host: HTMLElement, cls: string, head: string, text: string | null, color: string): HTMLElement {
  const el = document.createElement('span');
  el.className = 'tag3d ' + cls;
  el.style.color = color;
  const h = document.createElement('span');
  h.className = 'h';
  h.textContent = head;
  el.append(h);
  if (text) {
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = text;
    el.append(t);
  }
  el.style.opacity = '0';
  host.append(el);
  return el;
}

const v = new Vector3();
/** Places every visible tag near its anchor without overlapping another one; draws the leaders. */
function placeTags(tags: Tag[], camera: Camera, w: number, h: number, svg: SVGSVGElement | null) {
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  let lines = '';
  const order = [...tags].sort((a, b) => a.prio - b.prio);
  for (const t of order) {
    const o = t.show();
    if (o < 0.02) {
      if (t.el.style.opacity !== '0') t.el.style.opacity = '0';
      continue;
    }
    t.at(v).project(camera);
    if (v.z > 1) {
      t.el.style.opacity = '0';
      continue;
    }
    const ax = (v.x * 0.5 + 0.5) * w,
      ay = (-v.y * 0.5 + 0.5) * h;
    const G = 22;
    const right = t.side !== 'l';
    const cands = [
      [right ? ax + 10 : ax - t.w - 10, ay - t.h - G],
      [right ? ax - t.w - 10 : ax + 10, ay - t.h - G],
      [right ? ax + 10 : ax - t.w - 10, ay + G],
      [right ? ax - t.w - 10 : ax + 10, ay + G],
      [right ? ax + 10 : ax - t.w - 10, ay - t.h - G - 44],
      [right ? ax + 10 : ax - t.w - 10, ay + G + 44],
      [right ? ax + 10 : ax - t.w - 10, ay - t.h - G - 88],
      [right ? ax + 10 : ax - t.w - 10, ay + G + 88],
    ] as [number, number][];
    const M = 8;
    const fit = (x: number, y: number) => ({ x: Math.min(w - M - t.w, Math.max(M, x)), y: Math.min(h - M - t.h, Math.max(M, y)), w: t.w, h: t.h });
    const free = (r: { x: number; y: number; w: number; h: number }) => !placed.some((b) => r.x < b.x + b.w + 8 && r.x + r.w + 8 > b.x && r.y < b.y + b.h + 6 && r.y + r.h + 6 > b.y);
    let pick: { x: number; y: number; w: number; h: number } | null = null;
    for (const [x, y] of cands) {
      const r = fit(x, y);
      if (free(r)) {
        pick = r;
        break;
      }
    }
    if (!pick) {
      t.el.style.opacity = '0';
      continue;
    }
    placed.push(pick);
    t.el.style.opacity = String(Math.min(1, o).toFixed(3));
    t.el.style.transform = `translate3d(${pick.x.toFixed(1)}px, ${pick.y.toFixed(1)}px, 0)`;
    const cx = Math.min(pick.x + pick.w - 4, Math.max(pick.x + 4, ax));
    const cy = ay < pick.y ? pick.y : ay > pick.y + pick.h ? pick.y + pick.h : null;
    if (cy !== null)
      lines += `<line x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${t.color}" stroke-opacity="${(0.8 * o).toFixed(2)}"/><circle cx="${ax.toFixed(1)}" cy="${ay.toFixed(1)}" r="2.5" fill="${t.color}" fill-opacity="${o.toFixed(2)}"/>`;
  }
  if (svg) svg.innerHTML = lines;
}

export async function start(): Promise<void> {
  const canvas = $<HTMLCanvasElement>('#gl');
  if (!canvas) return;
  const narrowMQ = matchMedia('(max-width: 699px)');
  const probe = canvas.getContext('webgl2', { antialias: false, alpha: true });
  if (!probe) throw new Error('WebGL2 is not available');
  // A software rasteriser (no GPU: some VMs, remote desktops, CI runners) draws the scenes on the main thread and
  // freezes the page for seconds; the stills say the same thing. `?gl=force` keeps the scenes (tests, the curious).
  const info = probe.getExtension('WEBGL_debug_renderer_info');
  const rasteriser = info ? String(probe.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '';
  if (/swiftshader|llvmpipe|softpipe|software/i.test(rasteriser) && new URLSearchParams(location.search).get('gl') !== 'force') throw new Error('software WebGL (' + rasteriser + ')');
  const renderer = new WebGLRenderer({ canvas, antialias: false, alpha: true, powerPreference: 'high-performance' });
  const dpr = Math.min(devicePixelRatio || 1, narrowMQ.matches ? 1.5 : 2);
  renderer.setPixelRatio(dpr);
  renderer.autoClear = false;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    root.dataset.mode = 'stills';
    root.dataset.gl = 'off';
  });

  await document.fonts?.load('24px "Geist Mono"').catch(() => undefined);
  let raf = 0,
    last = performance.now(),
    size = { w: 0, h: 0 },
    lastP = -1,
    lastU = -1,
    frames = 0;
  const capture = new Capture();
  const boundary = new Boundary();
  const postC = new Post(),
    postB = new Post();
  postB.strength = 0.3;

  const capEl = $('[data-stage="capture"]'),
    boundaryEl = $('[data-stage="boundary"]');
  const visible = new Set<Element>();
  const io = new IntersectionObserver(
    (es) => {
      for (const e of es) {
        if (e.isIntersecting) visible.add(e.target);
        else visible.delete(e.target);
      }
      kick();
    },
    { rootMargin: '5% 0px' },
  );
  for (const el of [capEl, boundaryEl]) if (el) io.observe(el);

  // ---- Tags: real text, positioned from the camera each frame.
  const host = capEl ? $('.tags', capEl)! : null;
  const leaders = capEl ? capEl.querySelector<SVGSVGElement>('.leaders') : null;
  const st = () => capture.state;
  const tags: Tag[] = [];
  const add = (cls: string, head: string, text: string | null, color: string, prio: number, at: Tag['at'], show: Tag['show'], side?: 'l' | 'r') => {
    if (!host) return;
    const el = makeTag(host, cls, head, text, color);
    tags.push({ el, at, show, prio, color, w: 0, h: 0, side });
  };
  const LAYER = [
    { head: 'Pixels', text: `${counts.shas.preview} · screenshot`, color: '#E6ECF0' },
    { head: 'DOM', text: `${counts.dom} elements · colour = depth`, color: '#7FB0FF' },
    { head: 'Accessibility tree', text: `${counts.ax} nodes · ${counts.axNamed} named`, color: '#F5D98B' },
    { head: 'Network', text: `${counts.requests} requests · time →`, color: '#CFD8E0' },
  ];
  LAYER.forEach((l, k) =>
    add(
      'layer',
      l.head,
      l.text,
      l.color,
      20 + k,
      (o) => capture.anchor('Q', k, 0, 0, o),
      () => st().layerTags[k]! * (narrowMQ.matches && k > 0 && st().em[k]! < 0.9 ? 0 : 1),
      'l',
    ),
  );
  for (const b of perfLabels)
    add(
      'node',
      b.head,
      b.text,
      '#CFD8E0',
      45,
      (o) => capture.anchor('Q', 3, b.x, b.y, o),
      () => st().perfTags * (narrowMQ.matches ? 0 : 1),
    );
  add(
    'layer',
    `Production · ${counts.shas.production}`,
    null,
    '#9AA5AF',
    10,
    (o) => capture.anchor('P', 0, 0, 0, o),
    () => st().prodIn * (1 - st().prodOut),
    'l',
  );
  add(
    'layer',
    `Preview · ${counts.shas.preview}`,
    null,
    '#E6ECF0',
    11,
    (o) => capture.anchor('Q', 0, 1440, 900, o),
    () => st().prodIn * (1 - st().prodOut) * (narrowMQ.matches ? 0 : 1),
  );
  for (const n of axLabels)
    add(
      'node',
      `${n.role} · ${n.name}`,
      null,
      '#F5D98B',
      40,
      (o) => capture.anchor('Q', 2, n.b[0]! + n.b[2]! / 2, n.b[1]! + n.b[3]! / 2, o),
      () => st().axTags * (narrowMQ.matches ? 0 : 1),
    );
  let unintended = 0;
  scan.tags.forEach((t, i) => {
    const moved = t.classification !== 'environmental_difference';
    // On phones only the first two unintended findings get a tag; the rail lists every one.
    const prio = t.classification === 'unintended_change' ? (unintended++ < 2 ? 0 : 1) : 5;
    add(
      '',
      `${t.glyph} ${t.head}`,
      t.text,
      TONE[t.classification]!,
      prio + i * 0.1,
      (o) => {
        const s = st();
        const layer = s.sep > 0.05 ? 1 : 0;
        return capture.anchor('Q', layer, t.box.x + Math.min(t.box.width, 60) / 2, t.box.y, o, moved ? s.payoff * 1.1 : 0);
      },
      () => Math.max(st().tags, st().pins) * (capture.hot && capture.hot !== t.id && !scan.tags.find((x) => x.id === capture.hot && x.id === t.id) ? 0.3 : 1) * (narrowMQ.matches && prio > 0 ? 0 : 1),
    );
  });
  const measureTags = () => {
    for (const t of tags) {
      const o = t.el.style.opacity;
      t.el.style.opacity = '0';
      t.w = t.el.offsetWidth;
      t.h = t.el.offsetHeight;
      t.el.style.opacity = o;
    }
  };
  measureTags();
  document.fonts?.ready.then(measureTags);
  const bTags: Tag[] = [];
  const bHost = boundaryEl ? $('.tags', boundaryEl) : null;
  if (bHost)
    for (const a of boundary.anchors) {
      const el = makeTag(
        bHost,
        a.cls,
        a.id === 'key' ? `approve ${counts.shas.preview}` : a.label,
        null,
        a.cls.includes('key') ? '#34E39A' : a.cls.includes('out') ? '#9AA5AF' : a.cls === 'title' ? '#BFF4FF' : '#E6ECF0',
      );
      bTags.push({
        el,
        at: (o) => o.copy(a.at),
        show: () => 1,
        prio: a.cls === 'title' ? 0 : a.cls.includes('out') ? 1 : a.cls === 'key' ? 3 : 2,
        color: 'rgba(154,165,175,.6)',
        w: 0,
        h: 0,
        side: a.cls.includes('out') && a.at.x < 0 ? 'l' : 'r',
      });
    }
  const measureB = () => {
    for (const t of bTags) {
      t.w = t.el.offsetWidth;
      t.h = t.el.offsetHeight;
    }
  };
  measureB();
  document.fonts?.ready.then(measureB);

  // ---- The scrubbed timeline. One value, p, drives the scene, the rail and the stage readout.
  const proxy = { p: 0 };
  const rail = (window as unknown as { __rail?: (p: number) => void }).__rail;
  const pLabel = capEl ? $('[data-stage-p]', capEl) : null;
  let trigger: ScrollTrigger | null = null;
  const pin = $('[data-pin]');
  if (pin && !root.closest('[data-view="table"]')) {
    const tween = gsap.to(proxy, { p: 1, ease: 'none', paused: true, duration: 1 });
    trigger = ScrollTrigger.create({
      trigger: pin,
      start: () => `top top+=${$('.site-head')?.offsetHeight ?? 56}`,
      end: 'bottom bottom',
      scrub: studio ? true : 0.25,
      animation: tween,
      onUpdate: () => kick(),
    });
  }
  document.addEventListener('yo:diff', (e) => {
    capture.hot = (e as CustomEvent<{ id: string }>).detail.id;
    kick();
  });
  capEl?.closest('.pin-inner')?.addEventListener('focusout', (e) => {
    const to = (e as FocusEvent).relatedTarget as HTMLElement | null;
    if (!to?.dataset?.diff) {
      capture.hot = null;
      kick();
    }
  });

  // ---- Boundary: scroll walks the packet; the step buttons move the same value.
  let u = 0,
    uTo = 0,
    userHold = -1,
    lastStep = -1;
  document.addEventListener('yo:step', (e) => {
    const i = (e as CustomEvent<{ i: number }>).detail.i;
    uTo = Math.min(5.999, i + 0.999);
    userHold = scrollY;
    kick();
  });
  const walkFromScroll = () => {
    if (!boundaryEl || !visible.has(boundaryEl)) return;
    if (userHold >= 0) {
      if (Math.abs(scrollY - userHold) < 80) return;
      userHold = -1;
    }
    const r = boundaryEl.getBoundingClientRect();
    uTo = Math.min(5.999, Math.min(1, Math.max(0, (innerHeight * 0.92 - r.top) / (r.height + innerHeight * 0.35))) * 6.4);
  };
  addEventListener(
    'scroll',
    () => {
      walkFromScroll();
      kick();
    },
    { passive: true },
  );

  // ---- Render loop: runs only while a stage is on screen, the tab is visible and something changes.
  // The canvas lives inside the stage it is drawing (absolutely positioned, clipped by the stage's
  // overflow), so it scrolls and releases with that stage and can never cover another chapter.
  // It moves to the other stage only when that one comes on screen.
  const resize = (w: number, h: number) => {
    if (w === size.w && h === size.h) return false;
    size = { w, h };
    renderer.setSize(w, h, false);
    return true;
  };
  addEventListener('resize', () => {
    measureTags();
    measureB();
    kick();
  });
  const onScreen = (el: HTMLElement | null) => {
    if (!el || !visible.has(el)) return 0;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return 0;
    return Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  };
  const frame = (now: number, force = false) => {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    u += (uTo - u) * (1 - Math.exp(-dt * 5));
    const p = trigger ? proxy.p : 0;
    const vc = onScreen(capEl),
      vb = onScreen(boundaryEl);
    const owner = vc <= 0 && vb <= 0 ? null : vc >= vb ? capEl : boundaryEl;
    if (owner && canvas.parentElement !== owner) {
      owner.insertBefore(canvas, owner.querySelector('.leaders'));
      lastP = lastU = -1;
      force = true;
    }
    if (!owner) return;
    if (resize(owner.clientWidth, owner.clientHeight)) force = true;
    const vp = { x: 0, y: 0, w: size.w, h: size.h };
    const isC = owner === capEl;
    const need = force || (isC ? Math.abs(p - lastP) > 1e-5 || capture.hot !== null : Math.abs(u - lastU) > 1e-4);
    if (!need) return;
    renderer.setScissorTest(false);
    renderer.setRenderTarget(null);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    if (isC) {
      lastP = p;
      postC.setSize(Math.round(vp.w * dpr), Math.round(vp.h * dpr));
      capture.setViewportHeight(vp.h * dpr);
      capture.apply(p, vp.w / vp.h, narrowMQ.matches);
      postC.render(renderer, capture.scene, capture.camera, vp, p * 7.13);
      placeTags(tags, capture.camera, vp.w, vp.h, leaders);
      rail?.(p);
      if (pLabel) pLabel.textContent = `p ${p.toFixed(2)}`;
    } else {
      lastU = u;
      boundary.set(u);
      boundary.frame(vp.w / vp.h);
      postB.setSize(Math.round(vp.w * dpr), Math.round(vp.h * dpr));
      postB.render(renderer, boundary.scene, boundary.camera, vp, u);
      placeTags(bTags, boundary.camera, vp.w, vp.h, null);
      const step = Math.min(5, Math.floor(u + 0.02));
      if (step !== lastStep && userHold < 0) {
        lastStep = step;
        document.dispatchEvent(new CustomEvent('yo:step-scroll', { detail: { i: step } }));
      }
    }
    frames++;
    if (Math.abs(uTo - u) > 0.002) kick();
  };
  function kick() {
    if (!raf && visible.size && !document.hidden) raf = requestAnimationFrame((t) => frame(t));
  }
  document.addEventListener('visibilitychange', kick);
  gsap.ticker.add(() => {
    if (trigger && Math.abs(proxy.p - lastP) > 1e-5) kick();
  });

  await capture.ready;
  walkFromScroll();
  ScrollTrigger.refresh();
  root.dataset.gl = 'on';
  frame(performance.now(), true);
  kick();
  // For the stills renderer and the tests.
  (window as unknown as { __yomorai: unknown }).__yomorai = {
    renderer,
    capture,
    frames: () => frames,
    progress: () => proxy.p,
    scrollProgress: () => trigger?.progress ?? 0,
    state: () => capture.state,
    setWalk: (x: number) => {
      uTo = u = x;
      userHold = scrollY;
      frame(performance.now(), true);
    },
    redraw: () => frame(performance.now(), true),
    PW,
  };
}
