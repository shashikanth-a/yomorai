import pkg from '../../../package.json' with { type: 'json' };

/** The version and Node requirement of this release: the repository's package.json (inlined into the npm bundle). */
export const VERSION: string = pkg.version;

/** `engines.node` (">=26.12") as [major, minor]. */
export const MIN_NODE: [number, number] = (() => {
  const m = /(\d+)(?:\.(\d+))?/.exec(pkg.engines.node);
  return [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0)];
})();
