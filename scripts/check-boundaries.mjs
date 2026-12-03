#!/usr/bin/env node
// Dependency-boundary check (DEPLOYOPS-003).
//
// 1. Cloudflare-specific modules may be imported only from
//    packages/adapters-cloudflare and apps/worker.
// 2. packages/core may depend only on schemas, security and telemetry.
// 3. Pure analysis packages may not import adapters, apps or browser drivers.
// 4. The dashboard (apps/web/src) may import the full `@yomorai/schemas` for types only; values come from
//    `@yomorai/schemas/light`, loaded on demand, so zod and every schema stay out of the main bundle.
//
// Usage: node scripts/check-boundaries.mjs [rootDir]
// Exits 1 and lists every violation.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = process.argv[2] ?? process.cwd();
const CLOUDFLARE = /^(cloudflare:|@cloudflare\/|agents($|\/))/;
const CLOUDFLARE_ALLOWED = ['packages/adapters-cloudflare/', 'apps/worker/'];
const CORE_ALLOWED = new Set(['@yomorai/schemas', '@yomorai/security', '@yomorai/telemetry']);
const PURE = ['analysis-visual', 'analysis-dom', 'analysis-perf', 'analysis-runtime', 'schemas', 'security', 'reporting', 'scenarios'];
const PURE_FORBIDDEN = /^(@yomorai\/adapters-|playwright|@playwright\/|puppeteer|lighthouse)/;

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith('.d.ts')) yield p;
  }
}

const IMPORT = /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
const violations = [];

for (const top of ['packages', 'apps']) {
  let dir;
  try {
    dir = join(root, top);
    statSync(dir);
  } catch {
    continue;
  }
  for (const file of walk(dir)) {
    const rel = relative(root, file).split(sep).join('/');
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (CLOUDFLARE.test(spec) && !CLOUDFLARE_ALLOWED.some((a) => rel.startsWith(a))) {
        violations.push(`${rel}: imports "${spec}" — Cloudflare APIs are allowed only in ${CLOUDFLARE_ALLOWED.join(', ')}`);
      }
      if (rel.startsWith('packages/core/') && spec.startsWith('@yomorai/') && !CORE_ALLOWED.has(spec)) {
        violations.push(`${rel}: imports "${spec}" — core may depend only on ${[...CORE_ALLOWED].join(', ')}`);
      }
      const pure = PURE.find((p) => rel.startsWith(`packages/${p}/`));
      if (
        rel.startsWith('apps/web/src/') &&
        (spec === '@yomorai/schemas' || (spec.startsWith('@yomorai/schemas/') && spec !== '@yomorai/schemas/light')) &&
        !/^(?:import|export)\s+type\s/.test(m[0])
      ) {
        violations.push(`${rel}: imports values from "${spec}" — the dashboard imports the schemas for types only; use "@yomorai/schemas/light"`);
      }
      if (pure && PURE_FORBIDDEN.test(spec)) {
        violations.push(`${rel}: imports "${spec}" — ${pure} must stay free of adapters and browser drivers`);
      }
    }
  }
}

if (violations.length) {
  console.error(`Boundary violations (${violations.length}):`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log('Dependency boundaries: ok');
