/**
 * Spike: run the existing hypagon browser primitives over a raw Chrome CDP tab.
 *
 * Measures whether `observe()` is materially cheaper than raw HTML on the same
 * page, and whether `find` / `act` / `frames` / network capture work through a
 * `BrowserTarget` that is not Electron.
 *
 * The fixtures are served from a loopback HTTP server so the page URL is short
 * and the iframes are real same-origin frames, not `about:srcdoc` placeholders.
 *
 * Run:
 *   node --import ./scripts/sdk-package-register.mjs scripts/spike/cdp-token-spike.ts
 *   node --import ./scripts/sdk-package-register.mjs scripts/spike/cdp-token-spike.ts --headed
 *   node --import ./scripts/sdk-package-register.mjs scripts/spike/cdp-token-spike.ts --real
 */
import { createServer, type Server } from 'node:http';
import { createHumanizedBrowserTools } from '@hyperbolictonic/hypagon-stealth';
import type { Primitives, PrimitivesHost } from '@hyperbolictonic/hypagon-browser';
import { CdpConnection } from './cdp-connection.ts';
import { createPageTarget } from './chrome-target.ts';
import { launchChrome } from './chrome-launch.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const args = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};

const headed = args.includes('--headed');
const includeRealPage = args.includes('--real');
const budget = Number(arg('--budget', '8000')) || 8000;
const chromePath = arg('--chrome');

const staticHtml = `<!doctype html><html><head><title>Docs</title></head><body>
  <h1>Browser automation notes</h1>
  <p>This page describes a small deterministic workflow. It has headings, links and a form so the
  markdown projection has something worth measuring. The body text is intentionally a few sentences
  long, but not enormous.</p>
  <h2>Actions</h2>
  <button onclick="window.__clicked='docs'">Click me</button>
  <label>Search <input id="q" placeholder="Search docs"></label>
  <ul>
    <li><a href="#one">One</a></li>
    <li><a href="#two">Two</a></li>
    <li><a href="#three">Three</a></li>
  </ul>
</body></html>`;

const listHtml = `<!doctype html><html><head><title>Results</title></head><body>
  <h1>Search results</h1>
  <div id="app">Loading...</div>
  <script>
    setTimeout(() => {
      const items = Array.from({ length: 24 }, (_, i) =>
        '<article><h3>Item ' + (i + 1) + '</h3><p>Summary for item ' + (i + 1) +
        ' with enough text to make the list realistic.</p>' +
        '<button onclick="window.__clicked=&#39;item-' + (i + 1) + '&#39;">Open ' + (i + 1) + '</button></article>'
      ).join('');
      document.getElementById('app').innerHTML = '<h2>Found 24 results</h2>' + items;
    }, 250);
  </script>
</body></html>`;

const framesHtml = `<!doctype html><html><head><title>Frames</title></head><body>
  <h1>Frames</h1>
  <button onclick="window.__clicked='outer'">Outer button</button>
  <iframe src="/frame-a" width="320" height="120"></iframe>
  <iframe src="/frame-b" width="320" height="120"></iframe>
</body></html>`;

const frameA = `<!doctype html><html><body><button>Inside frame</button></body></html>`;
const frameB = `<!doctype html><html><body><input placeholder="Frame input"></body></html>`;

interface PageCase {
  name: string;
  url: string;
  settleMs: number;
  findText?: string;
  expectClick?: string;
  offscreenFind?: string;
  offscreenExpect?: string;
  frames?: boolean;
}

function pagesFor(base: string): PageCase[] {
  const pages: PageCase[] = [
    {
      name: 'static-doc',
      url: `${base}/static`,
      settleMs: 0,
      findText: 'Click me',
      expectClick: 'docs',
    },
    {
      name: 'js-list',
      url: `${base}/list`,
      settleMs: 700,
      findText: 'Open 3',
      expectClick: 'item-3',
      offscreenFind: 'Open 20',
      offscreenExpect: 'item-20',
    },
    {
      name: 'iframes',
      url: `${base}/frames`,
      settleMs: 500,
      findText: 'Outer button',
      expectClick: 'outer',
      frames: true,
    },
  ];
  if (includeRealPage) pages.push({ name: 'example.com', url: 'https://example.com', settleMs: 500 });
  return pages;
}

interface ViewMetrics {
  mdTokens: number;
  mdChars: number;
  textViewTokens: number;
  axTokens: number;
  htmlTokens: number;
  textTokens: number;
  preview: { markdown: string; text: string; ax: string };
}

interface InteractionMetrics {
  found: number;
  mark: { id: number; tag: string; role?: string; text: string } | null;
  act: any;
  clicked: string | null;
  clickOk: boolean | null;
  offscreen: { id: number; text: string; center?: { x: number; y: number }; clicked: string | null; ok: boolean } | null;
}

interface FrameMetrics {
  frames: number;
  frameControls: number;
  frameInfo: Array<{ url: string; controls: number; crossOrigin?: boolean }>;
  frameEval: Array<{ frameId: string; ok: boolean; error?: string; value?: string }>;
}

interface CaptureMetrics {
  screenshot: { width: number; height: number; bytes: number } | null;
  cookies: number;
  netEvents: number;
}

interface PageResult extends ViewMetrics, InteractionMetrics, FrameMetrics, CaptureMetrics {
  page: string;
  url: string;
  ratio: string;
  observeMs: number;
  error?: string;
}

function startFixtures(): Promise<{ server: Server; base: string }> {
  const routes = new Map<string, string>([
    ['/static', staticHtml],
    ['/list', listHtml],
    ['/frames', framesHtml],
    ['/frame-a', frameA],
    ['/frame-b', frameB],
  ]);
  const server = createServer((request, response) => {
    const path = (request.url || '/').split('?')[0] ?? '/';
    const body = routes.get(path);
    response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body ?? '<h1>Not found</h1>');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address !== 'object') {
        reject(new Error('fixture server did not bind'));
        return;
      }
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function measureViews(target: any, primitives: Primitives): Promise<ViewMetrics> {
  const markdown: any = await primitives.observe({ as: 'markdown', budget });
  const textView: any = await primitives.observe({ as: 'text', budget });
  const axView: any = await primitives.observe({ as: 'ax', budget });
  const html = await target.evaluate<string>('document.documentElement.outerHTML');
  const bodyText = await target.evaluate<string>('document.body ? (document.body.innerText || "") : ""');
  const mdText = String(markdown?.text ?? '');
  const mdTokens =
    typeof markdown?.tokens === 'number'
      ? markdown.tokens
      : Math.ceil(Number(markdown?.total ?? mdText.length) / 4);
  return {
    mdTokens,
    mdChars: mdText.length,
    textViewTokens: Math.ceil(Number(textView?.total ?? String(textView?.text ?? '').length) / 4),
    axTokens: Math.ceil(Number(axView?.total ?? String(axView?.text ?? '').length) / 4),
    htmlTokens: Math.ceil(html.length / 4),
    textTokens: Math.ceil(bodyText.length / 4),
    preview: {
      markdown: mdText.slice(0, 200),
      text: String(textView?.text ?? '').slice(0, 200),
      ax: String(axView?.text ?? '').slice(0, 200),
    },
  };
}

async function measureInteraction(
  page: PageCase,
  target: any,
  primitives: Primitives,
): Promise<InteractionMetrics> {
  let found = 0;
  let markInfo: InteractionMetrics['mark'] = null;
  let actInfo: any = null;
  let clicked: string | null = null;
  let clickOk: boolean | null = null;
  let offscreen: InteractionMetrics['offscreen'] = null;

  if (page.findText) {
    const matches: any = await primitives.find({ contains: page.findText });
    found = Number(matches?.count ?? matches?.marks?.length ?? 0);
    const marks = Array.isArray(matches?.marks) ? matches.marks : [];
    const mark =
      marks.find(
        (candidate: any) =>
          String(candidate?.tag || '').toLowerCase() === 'button' ||
          String(candidate?.role || '').toLowerCase() === 'button',
      ) ?? marks[0];
    if (mark) {
      markInfo = { id: mark.id, tag: mark.tag, role: mark.role, text: String(mark.text ?? '') };
      const acted: any = await primitives.act({ markId: mark.id, action: 'click' });
      actInfo = {
        ok: acted?.ok,
        action: acted?.action,
        target: acted?.target,
        hint: acted?.hint,
        error: acted?.error,
      };
      clickOk = acted?.ok !== false;
      await sleep(100);
      clicked = await target.evaluate<string | null>('window.__clicked ?? null');
      if (page.expectClick) clickOk = clicked === page.expectClick;
    }
  }

  if (page.offscreenFind) {
    const matches: any = await primitives.find({ contains: page.offscreenFind });
    const mark = Array.isArray(matches?.marks) ? matches.marks[0] : undefined;
    if (mark) {
      await primitives.act({ markId: mark.id, action: 'click' });
      await sleep(100);
      const value = await target.evaluate<string | null>('window.__clicked ?? null');
      offscreen = {
        id: mark.id,
        text: String(mark.text ?? ''),
        center: mark.center,
        clicked: value,
        ok: value === page.offscreenExpect,
      };
    }
  }

  return { found, mark: markInfo, act: actInfo, clicked, clickOk, offscreen };
}

async function measureFrames(page: PageCase, host: PrimitivesHost): Promise<FrameMetrics> {
  if (!page.frames) return { frames: 0, frameControls: 0, frameInfo: [], frameEval: [] };
  const data: any = await host.getFrames?.({ includeControls: true, maxFrames: 8 });
  const list = Array.isArray(data?.frames) ? data.frames : [];
  const evaluated =
    (await host.evaluateInFrames?.('document.body ? (document.body.innerText || "") : ""', { maxFrames: 8 })) ??
    [];
  return {
    frames: list.length,
    frameControls: list.reduce(
      (total: number, frame: any) => total + (Array.isArray(frame?.controls) ? frame.controls.length : 0),
      0,
    ),
    frameInfo: list.map((frame: any) => ({
      url: String(frame?.url ?? '').slice(0, 60),
      controls: Array.isArray(frame?.controls) ? frame.controls.length : 0,
      crossOrigin: frame?.crossOrigin,
    })),
    frameEval: evaluated.map((entry: any) => ({
      frameId: String(entry?.frameId ?? '').slice(0, 12),
      ok: entry?.ok === true,
      error: entry?.error,
      value: typeof entry?.value === 'string' ? entry.value.slice(0, 40) : undefined,
    })),
  };
}

async function measureCapture(target: any, host: PrimitivesHost, netBefore: number): Promise<CaptureMetrics> {
  const shot = await target.screenshot().catch(() => null);
  const cookies = await target.cookies().catch(() => []);
  return {
    screenshot: shot ? { width: shot.width, height: shot.height, bytes: shot.png.length } : null,
    cookies: cookies.length,
    netEvents: host.getNetworkTraffic().length - netBefore,
  };
}

async function measurePage(
  page: PageCase,
  target: any,
  host: PrimitivesHost,
  primitives: Primitives,
  netBefore: number,
): Promise<PageResult> {
  const started = Date.now();
  await target.navigate(page.url);
  if (page.settleMs) await sleep(page.settleMs);
  const views = await measureViews(target, primitives);
  const observeMs = Date.now() - started;
  const interaction = await measureInteraction(page, target, primitives);
  const frames = await measureFrames(page, host);
  const capture = await measureCapture(target, host, netBefore);
  return {
    page: page.name,
    url: page.url,
    ...views,
    ...interaction,
    ...frames,
    ...capture,
    ratio: `${(views.htmlTokens / Math.max(1, views.mdTokens)).toFixed(1)}x`,
    observeMs,
  };
}

function emptyResult(page: PageCase, error: unknown): PageResult {
  return {
    page: page.name,
    url: page.url,
    mdTokens: 0,
    mdChars: 0,
    textViewTokens: 0,
    axTokens: 0,
    htmlTokens: 0,
    textTokens: 0,
    ratio: '-',
    found: 0,
    mark: null,
    act: null,
    clicked: null,
    clickOk: null,
    offscreen: null,
    frames: 0,
    frameControls: 0,
    frameInfo: [],
    frameEval: [],
    screenshot: null,
    cookies: 0,
    netEvents: 0,
    observeMs: 0,
    preview: { markdown: '', text: '', ax: '' },
    error: error instanceof Error ? error.message : String(error),
  };
}

function printResults(results: PageResult[]): void {
  for (const result of results) {
    if (result.error) {
      console.log(`\n[${result.page}] ERROR ${result.error}`);
      continue;
    }
    console.log(
      `\n[${result.page}] md=${result.mdTokens} tok | text=${result.textViewTokens} tok | ` +
        `ax=${result.axTokens} tok | html=${result.htmlTokens} tok | bodyText=${result.textTokens} tok | ` +
        `${result.ratio} html/md | find=${result.found} mark=${JSON.stringify(result.mark)} | ` +
        `act=${JSON.stringify(result.act)} clicked=${result.clicked} ok=${result.clickOk} | ` +
        `offscreen=${JSON.stringify(result.offscreen)} | ` +
        `frames=${result.frames} controls=${result.frameControls} ${JSON.stringify(result.frameInfo)} | ` +
        `frameEval=${JSON.stringify(result.frameEval)} | net=${result.netEvents} | ` +
        `shot=${JSON.stringify(result.screenshot)} cookies=${result.cookies} | ${result.observeMs}ms`,
    );
    console.log(`  md:   ${result.preview.markdown.replace(/\s+/g, ' ').slice(0, 160)}`);
    console.log(`  text: ${result.preview.text.replace(/\s+/g, ' ').slice(0, 160)}`);
    console.log(`  ax:   ${result.preview.ax.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}

async function main(): Promise<void> {
  const fixtures = await startFixtures();
  const pages = pagesFor(fixtures.base);
  const results: PageResult[] = [];

  try {
    const chrome = await launchChrome({ chromePath, headless: !headed });
    const cdp = await CdpConnection.connect(chrome.browserWs);
    const target = await createPageTarget(cdp);
    const { host, primitives } = createHumanizedBrowserTools({
      target,
      profile: { mouseSpeedPxPerSec: 6000, typingWpm: 600, clickDwellMs: 0 },
    });

    try {
      for (const page of pages) {
        const netBefore = host.getNetworkTraffic().length;
        try {
          results.push(await measurePage(page, target, host, primitives, netBefore));
        } catch (error) {
          results.push(emptyResult(page, error));
        }
      }
    } finally {
      await target.close().catch(() => undefined);
      cdp.close();
      await chrome.close();
    }
  } finally {
    await closeServer(fixtures.server);
  }

  printResults(results);
  console.log(`\nJSON\n${JSON.stringify({ budget, headed, results }, null, 2)}`);
  if (results.some((result) => result.error)) process.exitCode = 1;
}

await main();
