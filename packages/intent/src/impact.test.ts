import { describe, expect, it } from 'vitest';
import type { ChangedFile } from '@yomorai/schemas';
import { RoutesConfig } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import { analyzeImpact } from './impact.ts';
import { discoverRoutes } from './routes.ts';
import { buildImportGraph } from './source-graph.ts';

const change = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({ path, status: 'modified', additions: 1, deletions: 1, ...extra });

function run(files: Record<string, string>, changed: ChangedFile[], routesConfig: Record<string, unknown> = {}): ImpactAnalysis {
  const graph = buildImportGraph(files);
  const routes = discoverRoutes(files, RoutesConfig.parse(routesConfig), { graph });
  return analyzeImpact({ files, changed, routes, graph });
}
const paths = (impact: ImpactAnalysis): string[] => impact.affectedRoutes.map((r) => r.path);

/** A small React Router application: JSX route tree in App.tsx, shell around it. */
const app: Record<string, string> = {
  'package.json': '{"dependencies":{"react-router-dom":"7.0.0"}}',
  'README.md': '# App',
  'vite.config.ts': `import { defineConfig } from 'vite';\nexport default defineConfig({});`,
  'src/main.tsx': `import { App } from './App';\nimport './styles/tokens.css';\nimport './styles/global.css';\nrender(<App />);`,
  'src/App.tsx': [
    `import { Routes, Route } from 'react-router-dom';`,
    `import { Nav } from './components/Nav';`,
    `import { RequireAuth } from './auth/RequireAuth';`,
    `import { Home } from './pages/Home';`,
    `import { Products } from './pages/Products';`,
    `import { Product } from './pages/Product';`,
    `import { Cart } from './pages/Cart';`,
    `import { Account } from './pages/Account';`,
    `import { About } from './pages/About';`,
    `export function App() {`,
    `  return (<><Nav /><Routes>`,
    `    <Route path="/" element={<Home />} />`,
    `    <Route path="/products" element={<Products />} />`,
    `    <Route path="/products/:id" element={<Product />} />`,
    `    <Route path="/cart" element={<Cart />} />`,
    `    <Route path="/account" element={<RequireAuth><Account /></RequireAuth>} />`,
    `    <Route path="/about" element={<About />} />`,
    `  </Routes></>);`,
    `}`,
  ].join('\n'),
  'src/components/Nav.tsx': `import { Link } from 'react-router-dom';\nexport function Nav() { return <nav className="nav"><Link to="/">Home</Link><Link to="/cart">Cart</Link><a href="https://example.org/x">Out</a></nav>; }`,
  'src/auth/RequireAuth.tsx': `import { useSession } from './session';\nexport function RequireAuth({ children }) { useSession(); return children; }`,
  'src/auth/session.ts': `export function useSession() { return fetch('/api/session'); }`,
  'src/components/Button.tsx': `import './button.css';\nexport function Button(props) { return <button className="btn" {...props} />; }`,
  'src/components/button.css': `.btn { border-radius: var(--radius-button); color: var(--color-ink); }`,
  'src/components/Price.tsx': `export const Price = ({ value }) => <span className="price">{value}</span>;`,
  'src/components/Price.test.tsx': `import { Price } from './Price';\nimport { Home } from '../pages/Home';\ntest('x', () => { Price; Home; });`,
  'src/components/ProductCard.tsx': `import { Link } from 'react-router-dom';\nimport { Price } from './Price';\nimport type { Product } from '../types';\nexport function ProductCard({ p }: { p: Product }) { return <Link to={\`/products/\${p.id}\`}><Price value={p.price} /></Link>; }`,
  'src/types.ts': `export interface Product { id: string; price: number }`,
  'src/hooks/useCart.ts': `import useSWR from 'swr';\nexport function useCart() { return useSWR('/api/cart', fetcher); }`,
  'src/pages/Home.tsx': `import { ProductCard } from '../components/ProductCard';\nimport { Link } from 'react-router-dom';\nexport function Home() { return <main><ProductCard /><Link to="/about">About</Link></main>; }`,
  'src/pages/Products.tsx': `import { ProductCard } from '../components/ProductCard';\nimport { Button } from '../components/Button';\nexport function Products() { return <main><ProductCard /><Button /></main>; }`,
  'src/pages/Product.tsx': `import { Price } from '../components/Price';\nimport { Button } from '../components/Button';\nimport { useNavigate } from 'react-router-dom';\nexport function Product() { const navigate = useNavigate(); return <main><Price /><Button onClick={() => navigate('/cart')} /></main>; }`,
  'src/pages/Cart.tsx': `import { useCart } from '../hooks/useCart';\nimport { Button } from '../components/Button';\nexport function Cart() { useCart(); return <Button />; }`,
  'src/pages/Account.tsx': `export function Account() { return <main style={{ color: 'var(--color-accent)' }} />; }`,
  'src/pages/About.tsx': `export function About() { return <main className="prose">About</main>; }`,
  'src/styles/tokens.css': `:root {\n  --radius-button: 4px;\n  --color-ink: #111;\n  --color-accent: #06c;\n  --color-page: #fff;\n  --prose-ink: var(--color-ink);\n  --unused: 1px;\n}`,
  'src/styles/global.css': `body { background: var(--color-page); }\n.prose { color: var(--prose-ink); }`,
};

describe('affected routes', () => {
  it('[INTENT-002] marks the routes that import a changed component, with the import chain', () => {
    const impact = run(app, [change('src/components/Price.tsx')]);
    expect(impact.affectedRoutes).toEqual([
      { path: '/', impact: 'direct', justification: ['src/pages/Home.tsx', 'src/components/ProductCard.tsx', 'src/components/Price.tsx'], source: 'filesystem' },
      { path: '/products', impact: 'direct', justification: ['src/pages/Products.tsx', 'src/components/ProductCard.tsx', 'src/components/Price.tsx'], source: 'filesystem' },
      { path: '/products/:id', impact: 'direct', justification: ['src/pages/Product.tsx', 'src/components/Price.tsx'], source: 'filesystem' },
    ]);
    expect(impact.affectedComponents).toEqual([{ file: 'src/components/Price.tsx', name: 'Price', impact: 'direct', changeKind: 'modified' }]);
    expect(impact.appFilesChanged).toBe(1);
  });

  it('[INTENT-002] a changed route module affects its own route and nothing else', () => {
    const impact = run(app, [change('src/pages/About.tsx', { status: 'added' })]);
    expect(impact.affectedRoutes).toEqual([{ path: '/about', impact: 'direct', justification: ['src/pages/About.tsx'], source: 'filesystem' }]);
    expect(impact.affectedComponents[0]).toMatchObject({ name: 'About', changeKind: 'added' });
  });

  it('[INTENT-002] files outside the application graph affect no route', () => {
    const impact = run(app, [change('README.md'), change('vite.config.ts'), change('src/components/Price.test.tsx'), change('docs/guide.md', { status: 'added' }), change('package.json')]);
    expect(impact.affectedRoutes).toEqual([]);
    expect(impact.affectedComponents).toEqual([]);
    expect(impact.appFilesChanged).toBe(0);
    expect(impact.dataDependencies).toEqual([]);
    expect(impact.navigation).toEqual([]);
  });

  it('[INTENT-002] a type-only import is not a reason to mark a route', () => {
    expect(paths(run(app, [change('src/types.ts')]))).toEqual([]);
  });

  it('[INTENT-002] a wrapper affects only the routes it wraps; shell components affect every route', () => {
    const wrapper = run(app, [change('src/auth/session.ts')]);
    expect(wrapper.affectedRoutes).toEqual([
      { path: '/account', impact: 'direct', justification: ['rendered around the route', 'src/auth/RequireAuth.tsx', 'src/auth/session.ts'], source: 'filesystem' },
    ]);
    const shell = run(app, [change('src/components/Nav.tsx')]);
    expect(paths(shell)).toEqual(['/', '/about', '/account', '/cart', '/products', '/products/:id']);
    expect(shell.affectedRoutes[0]?.justification).toEqual(['rendered around the route', 'src/App.tsx', 'src/components/Nav.tsx']);
  });

  it('[INTENT-002] an edited route table affects the routes named in the patch', () => {
    const named = run(app, [change('src/App.tsx', { patch: '@@ -14,1 +14,1 @@\n-    <Route path="/cart" element={<Cart />} />\n+    <Route path="/cart" element={<Cart compact />} />' })]);
    expect(named.affectedRoutes).toEqual([{ path: '/cart', impact: 'direct', justification: ['route table changed', 'src/App.tsx'], source: 'filesystem' }]);
    expect(paths(run(app, [change('src/App.tsx')]))).toHaveLength(6);
  });

  it('[INTENT-002] terminates on cyclic imports', () => {
    const files = {
      ...app,
      'src/components/Price.tsx': `import { fmt } from './fmt';\nexport const Price = () => fmt();`,
      'src/components/fmt.ts': `import { Price } from './Price';\nimport { more } from './more';\nexport const fmt = () => Price;`,
      'src/components/more.ts': `import { fmt } from './fmt';\nexport const more = () => fmt;`,
    };
    expect(paths(run(files, [change('src/components/more.ts')]))).toEqual(['/', '/products', '/products/:id']);
  });

  it('[INTENT-002] a changed Next.js layout affects the routes beneath it', () => {
    const files = {
      'package.json': '{"dependencies":{"next":"15.0.0"}}',
      'app/layout.tsx': `import './globals.css';\nexport default function Root({ children }) { return children; }`,
      'app/globals.css': 'body { margin: 0 }',
      'app/page.tsx': 'export default function Home() { return null; }',
      'app/shop/layout.tsx': `import { Sidebar } from '../../components/Sidebar';\nexport default function Shop({ children }) { return children; }`,
      'app/shop/page.tsx': 'export default function ShopHome() { return null; }',
      'app/shop/[id]/page.tsx': 'export default function Item() { return null; }',
      'components/Sidebar.tsx': 'export function Sidebar() { return null; }',
    };
    expect(paths(run(files, [change('components/Sidebar.tsx')]))).toEqual(['/shop', '/shop/:id']);
    const global = run(files, [change('app/globals.css')]);
    expect(paths(global)).toEqual(['/', '/shop', '/shop/:id']);
    expect(global.affectedRoutes[0]?.justification).toEqual(['global stylesheet', 'app/layout.tsx', 'app/globals.css']);
  });
});

describe('stylesheets and tokens', () => {
  it('[INTENT-002] a component stylesheet affects the routes that render the component', () => {
    const impact = run(app, [change('src/components/button.css', { patch: '@@\n-.btn { padding: 4px; }\n+.btn { padding: 8px; }' })]);
    expect(paths(impact)).toEqual(['/cart', '/products', '/products/:id']);
    expect(impact.affectedRoutes[0]?.justification).toEqual(['src/pages/Cart.tsx', 'src/components/Button.tsx', 'src/components/button.css']);
    expect(impact.changedTokens).toEqual([]);
  });

  it('[INTENT-002] a global stylesheet imported by the entry module affects every route', () => {
    const impact = run(app, [change('src/styles/global.css', { patch: '@@\n-body { margin: 0; }\n+body { margin: 8px; }' })]);
    expect(paths(impact)).toEqual(['/', '/about', '/account', '/cart', '/products', '/products/:id']);
    for (const route of impact.affectedRoutes) {
      expect(route.impact).toBe('direct');
      expect(route.justification).toEqual(['global stylesheet', 'src/main.tsx', 'src/styles/global.css']);
    }
  });

  it('[INTENT-002] a token change maps to the files using that token, not to every route', () => {
    const impact = run(app, [change('src/styles/tokens.css', { patch: '@@ -1,3 +1,3 @@\n :root {\n-  --radius-button: 4px;\n+  --radius-button: 999px;\n   --color-ink: #111;' })]);
    expect(impact.changedTokens).toEqual(['--radius-button']);
    expect(paths(impact)).toEqual(['/cart', '/products', '/products/:id']);
    expect(impact.affectedRoutes[0]).toEqual({
      path: '/cart',
      impact: 'direct',
      source: 'filesystem',
      justification: ['token --radius-button styles .btn in src/components/button.css', 'src/pages/Cart.tsx', 'src/components/Button.tsx'],
    });
    expect(impact.affectedComponents).toEqual([
      { file: 'src/components/Button.tsx', name: 'Button', impact: 'direct', changeKind: 'dependency' },
      { file: 'src/styles/tokens.css', name: null, impact: 'direct', changeKind: 'modified' },
    ]);
  });

  it('[INTENT-002] follows tokens used in source files and tokens derived from other tokens', () => {
    const accent = run(app, [change('src/styles/tokens.css', { patch: '@@\n-  --color-accent: #06c;\n+  --color-accent: #c06;' })]);
    expect(paths(accent)).toEqual(['/account']);
    expect(accent.affectedRoutes[0]?.justification).toEqual(['token --color-accent', 'src/pages/Account.tsx']);

    const ink = run(app, [change('src/styles/tokens.css', { patch: '@@\n-  --color-ink: #111;\n+  --color-ink: #222;' })]);
    expect(ink.changedTokens).toEqual(['--color-ink', '--prose-ink']);
    // .btn (button.css) and .prose (global.css, via --prose-ink)
    expect(paths(ink)).toEqual(['/about', '/cart', '/products', '/products/:id']);

    expect(paths(run(app, [change('src/styles/tokens.css', { patch: '@@\n-  --unused: 1px;\n+  --unused: 2px;' })]))).toEqual([]);
  });

  it('[INTENT-002] a token used by an element selector of a global stylesheet affects every route', () => {
    const impact = run(app, [change('src/styles/tokens.css', { patch: '@@\n-  --color-page: #fff;\n+  --color-page: #fafafa;' })]);
    expect(paths(impact)).toHaveLength(6);
    expect(impact.affectedRoutes[0]?.justification).toEqual(['token --color-page', 'global stylesheet', 'src/styles/global.css']);
  });

  it('[INTENT-002] without a patch every token the stylesheet defines is treated as changed', () => {
    const impact = run(app, [change('src/styles/tokens.css')]);
    expect(impact.changedTokens).toEqual(['--color-accent', '--color-ink', '--color-page', '--prose-ink', '--radius-button', '--unused']);
    expect(paths(impact)).toHaveLength(6);
  });
});

describe('data dependencies', () => {
  const dataApp = (source: string, extra: Record<string, string> = {}): Record<string, string> => ({
    ...app,
    'src/hooks/useCart.ts': source,
    ...extra,
  });

  it('[INTENT-006] lists literal, templated and client-library request targets of a changed module', () => {
    const impact = run(
      dataApp(
        [
          `import axios from 'axios';`,
          `import useSWR from 'swr';`,
          `import { useQuery } from '@tanstack/react-query';`,
          `const API = '/api/v2';`,
          `export function useCart(id: string) {`,
          `  // fetch('/api/commented-out')`,
          `  const text = "fetch('/api/in-a-string')";`,
          `  fetch('/api/cart');`,
          `  fetch(\`/api/cart/\${id}/items?expand=\${text}\`, { method: 'POST' });`,
          `  fetch('/api/items/' + id);`,
          `  fetch(\`\${API}/totals\`);`,
          `  fetch(\`\${import.meta.env.VITE_API}/remote\`);`,
          `  fetch(new URL('/api/absolute', location.origin));`,
          `  axios.get<Cart>('/api/coupons');`,
          `  axios.post("/api/checkout", {});`,
          `  axios({ method: 'put', url: '/api/profile' });`,
          `  useSWR(id ? '/api/swr' : null, fetcher);`,
          `  useSWR(['/api/swr-key', id]);`,
          `  useQuery({ queryKey: ['prices'], queryFn: () => fetch('/api/prices').then((r) => r.json()) });`,
          `  useQuery({ queryKey: ['/api/query-key'] });`,
          `  params.get('/api-not-a-request');`,
          `}`,
        ].join('\n'),
      ),
      [change('src/hooks/useCart.ts')],
    );
    expect(impact.dataDependencies).not.toBe('undiscoverable');
    expect((impact.dataDependencies as { endpoint: string }[]).map((d) => d.endpoint)).toEqual([
      '/api/absolute',
      '/api/cart',
      '/api/cart/:param/items',
      '/api/checkout',
      '/api/coupons',
      '/api/items/:param',
      '/api/prices',
      '/api/profile',
      '/api/query-key',
      '/api/swr',
      '/api/swr-key',
      '/api/v2/totals',
      '/remote',
    ]);
    expect(impact.dataDependencies).toContainEqual({ endpoint: '/api/cart', usedBy: 'src/hooks/useCart.ts', impact: 'direct' });
    expect(impact.unresolvedDataModules).toEqual([]);
    // The routes rendering the hook's consumers are affected.
    expect(impact.affectedRoutes).toEqual([{ path: '/cart', impact: 'direct', justification: ['src/pages/Cart.tsx', 'src/hooks/useCart.ts'], source: 'filesystem' }]);
  });

  it('[INTENT-006] includes the requests of the functions a changed module imports', () => {
    const files = dataApp(`import { getCart } from '../lib/api';\nimport * as legacy from '../lib/legacy';\nexport function useCart() { return getCart(); }`, {
      'src/lib/api.ts': [
        `const BASE = '/api';`,
        `function request(path: string, init?: RequestInit) { return fetch(BASE + path, init); }`,
        `function postJson(path: string, body: unknown): Promise<Response> { return fetch(path, { method: 'POST' }); }`,
        `export const getCart = () => request('/cart');`,
        `export async function addToCart(id: string) { return postJson('/api/cart/add', { id }); }`,
        `export function getOrders() { return fetch('/api/orders'); }`,
      ].join('\n'),
      'src/lib/legacy.ts': `export function old() { return fetch('/legacy/cart'); }`,
    });
    expect(run(files, [change('src/hooks/useCart.ts')]).dataDependencies).toEqual([
      { endpoint: '/api/cart', usedBy: 'src/hooks/useCart.ts', impact: 'direct' },
      { endpoint: '/legacy/cart', usedBy: 'src/hooks/useCart.ts', impact: 'speculative' },
    ]);
    expect(run(files, [change('src/lib/api.ts')]).dataDependencies).toEqual([
      { endpoint: '/api/cart', usedBy: 'src/lib/api.ts', impact: 'direct' },
      { endpoint: '/api/cart/add', usedBy: 'src/lib/api.ts', impact: 'direct' },
      { endpoint: '/api/orders', usedBy: 'src/lib/api.ts', impact: 'direct' },
    ]);
  });

  it('[INTENT-006] reports undiscoverable when a changed module requests only run-time built targets', () => {
    const impact = run(dataApp(`export function useCart(resource, id) {\n  const url = buildUrl(resource, id);\n  return fetch(url).then((r) => r.json());\n}`), [change('src/hooks/useCart.ts')]);
    expect(impact.dataDependencies).toBe('undiscoverable');
    expect(impact.unresolvedDataModules).toEqual(['src/hooks/useCart.ts']);
  });

  it('[INTENT-006] lists what was found when only some targets are unresolvable, and names the module', () => {
    const impact = run(dataApp(`export function useCart(endpoints) {\n  fetch(endpoints.cart);\n  return fetch('/api/cart');\n}`), [change('src/hooks/useCart.ts')]);
    expect(impact.dataDependencies).toEqual([{ endpoint: '/api/cart', usedBy: 'src/hooks/useCart.ts', impact: 'direct' }]);
    expect(impact.unresolvedDataModules).toEqual(['src/hooks/useCart.ts']);
  });

  it('[INTENT-006] a module without requests has an empty list, not undiscoverable', () => {
    expect(run(app, [change('src/components/Price.tsx')]).dataDependencies).toEqual([]);
  });
});

describe('navigation', () => {
  it('[INTENT-006] lists the links that lead to affected routes', () => {
    const impact = run(app, [change('src/hooks/useCart.ts')]);
    expect(impact.navigation).toEqual([
      { from: '/products/:id', to: '/cart' },
      { from: 'src/components/Nav.tsx', to: '/cart' },
    ]);
    const product = run(app, [change('src/pages/Product.tsx')]);
    expect(product.navigation).toEqual([{ from: 'src/components/ProductCard.tsx', to: '/products/:id' }]);
    expect(run(app, [change('src/pages/About.tsx')]).navigation).toEqual([{ from: '/', to: '/about' }]);
  });

  it('[INTENT-006] recognises anchors, router links, object link tables and imperative navigation', () => {
    const files = {
      ...app,
      'src/pages/Home.tsx': [
        `import { Link, NavLink, useNavigate } from 'react-router-dom';`,
        `const links = [{ to: '/cart', label: 'Cart' }, { href: '/account' }];`,
        `export function Home() {`,
        `  const navigate = useNavigate();`,
        `  const router = useRouter();`,
        `  return <main>`,
        `    <a href="/about?ref=home#team">About</a>`,
        `    <NavLink to={'/products'}>Products</NavLink>`,
        `    <Link to="relative">Relative</Link>`,
        `    <a href="//cdn.example.org/x">CDN</a>`,
        `    <button onClick={() => navigate(\`/products/\${id}\`)} />`,
        `    <button onClick={() => router.push('/cart')} />`,
        `    <span title="/not-a-link">{"<a href='/also-not'>"}</span>`,
        `  </main>;`,
        `}`,
      ].join('\n'),
    };
    const all = ['About', 'Account', 'Cart', 'Product', 'Products'].map((name) => change(`src/pages/${name}.tsx`));
    expect(run(files, all).navigation.filter((l) => l.from === '/')).toEqual([
      { from: '/', to: '/about' },
      { from: '/', to: '/account' },
      { from: '/', to: '/cart' },
      { from: '/', to: '/products' },
      { from: '/', to: '/products/:id' },
    ]);
  });
});

describe('change scope for interaction scenarios (SCEN-011, opt-in)', () => {
  const scope = (changed: ChangedFile[]) => run(app, changed).changeScope!;

  it('[SCEN-011] a shared component counts as a change of every route that imports it, transitively', () => {
    expect(scope([change('src/components/Price.tsx')])).toEqual({ allRoutes: null, routes: ['/', '/products', '/products/:id'], global: false });
    expect(scope([change('src/components/Button.tsx')])).toEqual({ allRoutes: null, routes: ['/cart', '/products', '/products/:id'], global: false });
    // A wrapper changes the routes it wraps, through their import graph.
    expect(scope([change('src/auth/session.ts')]).routes).toEqual(['/account']);
  });

  it('[SCEN-011] a change of one page changes only that route', () => {
    expect(scope([change('src/pages/About.tsx')])).toEqual({ allRoutes: null, routes: ['/about'], global: false });
    expect(scope([change('src/pages/Cart.tsx'), change('README.md'), change('src/components/Price.test.tsx')])).toEqual({ allRoutes: null, routes: ['/cart'], global: false });
  });

  it('[SCEN-011] global, configuration, routing, shell and unplaceable changes count as a change of every route', () => {
    const all = (changed: ChangedFile[]) => scope(changed).allRoutes;
    expect(all([change('src/styles/global.css', { patch: '@@ -1 +1 @@\n-body { background: var(--color-page); }\n+body { background: #fafafa; }' })])).toMatch(
      /global stylesheet src\/styles\/global\.css/,
    );
    expect(all([change('src/styles/tokens.css', { patch: '@@ -2 +2 @@\n-  --radius-button: 4px;\n+  --radius-button: 999px;' })])).toMatch(/design tokens/);
    expect(all([change('package.json')])).toMatch(/outside the application modules/);
    expect(all([change('pnpm-lock.yaml')])).toMatch(/outside the application modules/);
    expect(all([change('vite.config.ts')])).toMatch(/outside the application modules/);
    expect(all([change('src/App.tsx')])).toMatch(/route table/);
    expect(all([change('src/components/Nav.tsx')])).toMatch(/shell|every route/);
    expect(all([change('src/store/cart.ts')])).toMatch(/cannot place|shared application state/);
    expect(all([change('src/lib/unused.ts', { status: 'added' })])).toMatch(/cannot place/);
  });

  it('[CLASS-019, SCEN-011] a change that may alter every route is global, and so is one the import graph cannot place or trace; one traced to its routes is not', () => {
    const global = (changed: ChangedFile[]) => scope(changed).global;
    expect(global([change('src/styles/global.css', { patch: '@@ -1 +1 @@\n-body { background: var(--color-page); }\n+body { background: #fafafa; }' })])).toBe(true);
    expect(global([change('package.json')])).toBe(true);
    expect(global([change('src/App.tsx')])).toBe(true);
    // No route can be traced to it: it may still reach anything, so nothing is put down to production drift.
    expect(global([change('src/lib/unused.ts', { status: 'added' })])).toBe(true);
    expect(scope([change('src/lib/unused.ts', { status: 'added' })]).allRoutes).toContain('cannot place');
    // Not in the import graph at all (a diff-only review): the same.
    expect(global([change('src/not-in-graph.tsx')])).toBe(true);
    // Any global reason makes the whole change global, whichever came first.
    expect(global([change('src/lib/unused.ts', { status: 'added' }), change('package.json')])).toBe(true);
    expect(global([change('src/pages/About.tsx')])).toBe(false);
  });
});
