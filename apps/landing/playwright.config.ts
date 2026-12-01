import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';

/**
 * The built site is static and stateless, so its tests run fully parallel
 * against one server. The tests tagged @timing measure the page itself (frame
 * rate, a scroll-driven timeline, wheel scrolling, Lighthouse): they run in a
 * project of their own, after every other test has finished, one at a time,
 * so no other test competes with them for the CPU and GPU.
 *
 *   playwright test                     everything, @timing last
 *   playwright test --project site      the tests that do not measure timing
 *   playwright test --project timing --no-deps   only the timing tests
 *
 * The server's port is free at start-up (LANDING_PORT overrides it); the
 * runner passes it on to its workers through the environment.
 */
function freePort(): number {
  const script = "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})";
  return Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
}
process.env.LANDING_PORT ??= String(freePort());
const PORT = Number(process.env.LANDING_PORT);

export default defineConfig({
  testDir: './tests',
  globalSetup: '../../verification/playwright-browser-setup.ts',
  timeout: 90_000,
  workers: Number(process.env.YOMORAI_LANDING_WORKERS) || 4,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1440, height: 900 },
    // The real GPU where there is one (macOS: ANGLE on Metal); otherwise software GL, where frame rate is recorded but not judged.
    launchOptions: {
      // LIGHTHOUSE_GL=swiftshader runs the suite with software GL on a Mac too, as on a CI runner without a GPU.
      args:
        process.platform === 'darwin' && process.env.LIGHTHOUSE_GL !== 'swiftshader'
          ? ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist']
          : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
    },
  },
  projects: [
    { name: 'site', fullyParallel: true, grepInvert: /@timing/ },
    { name: 'timing', fullyParallel: false, grep: /@timing/, dependencies: ['site'] },
  ],
  webServer: { command: `PORT=${PORT} ../../node_modules/.bin/tsx scripts/serve.ts`, url: `http://127.0.0.1:${PORT}/`, reuseExistingServer: !process.env.CI, timeout: 30_000 },
});
