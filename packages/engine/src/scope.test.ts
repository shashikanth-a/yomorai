import { describe, expect, it } from 'vitest';
import { concreteScopeRoutes } from './pipeline.ts';

describe('change scope', () => {
  it('[SCEN-014] a scope pattern covers every known concrete route it matches, by the path a visit uses', () => {
    const known = [{ path: '/products/:id', visit: '/products/3' }, { path: '/products/7' }, { path: '/docs/a/b' }, { path: '/cart' }];
    expect(concreteScopeRoutes(['/products/:id', '/docs/*', '/about'], known).sort()).toEqual(['/about', '/docs/*', '/docs/a/b', '/products/3', '/products/7', '/products/:id']);
    // A concrete scope entry stays as it is and adds nothing else.
    expect(concreteScopeRoutes(['/cart'], known)).toEqual(['/cart']);
  });
});
