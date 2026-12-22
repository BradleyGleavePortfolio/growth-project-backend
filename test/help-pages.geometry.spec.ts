// FIX-1126-R1 (LS1126-B1): a real-browser layout check for every /help route,
// and for every policy page (PRIVACY-WORDS-BE: two long Status addresses).
// Each page is laid out in headless Chrome at phone widths (iPhone 390, Android
// 360, and 300 / 277 = those two at 130% text) and must never be wider than the
// screen: no sideways scroll from the contact table or a long URL. The same at 200%
// text, on 390, 360 and 320 wide screens (LO-1340 C6).
// CI runners ship Google Chrome; set CHROME_BIN to point at another build.
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { renderHelpPage, type HelpPage } from '../src/public-pages/help-pages.html';
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';

const PAGES: HelpPage[] = [
  'index',
  'setup',
  'first-client',
  'tour',
  'faq',
  'support',
  'contact',
  'delete-account',
];
const TRUST: TrustPage[] = ['privacy', 'consumer-health', 'terms', 'security', 'status'];
const WIDTHS = [390, 360, 300, 277];
const LARGE_TEXT_WIDTHS = [390, 360, 320];
const CHROME = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p): p is string => !!p && existsSync(p));

/** The page as a reader at 200% text sees it: every font size doubled, nothing else. */
const doubled = (html: string): string => {
  const large = html.replace(/font-size: (\d+)px/g, (_, px) => `font-size: ${Number(px) * 2}px`);
  expect(large).toContain('font-size: 80px'); // the h1, 40px as designed
  return large.replace('<style>', '<style>html { font-size: 32px; }');
};

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

// One Chrome run: every page x width in its own same-origin srcdoc frame; the
// harness writes each frame's document width and viewport width into #out.
function measure<P extends string>(
  pages: P[],
  render: (p: P) => string,
  widths: number[],
): Array<[string, number, number]> {
  const frames = pages
    .flatMap((p) =>
      widths.map(
        (w) =>
          `<iframe data-k="${p}@${w}" style="width:${w}px;height:800px;border:0;display:block" srcdoc="${attr(render(p))}"></iframe>`,
      ),
    )
    .join('');
  const script = `addEventListener('load',function(){document.getElementById('out').textContent=JSON.stringify(
    [].map.call(document.querySelectorAll('iframe'),function(f){return [f.dataset.k,f.contentDocument.documentElement.scrollWidth,f.contentWindow.innerWidth];}));});`;
  const dir = mkdtempSync(join(tmpdir(), 'help-geometry-'));
  try {
    const file = join(dir, 'harness.html');
    writeFileSync(
      file,
      `<!doctype html><html><body style="margin:0"><pre id="out"></pre>${frames}<script>${script}</script></body></html>`,
    );
    const dom = execFileSync(
      CHROME as string,
      [
        '--headless',
        '--no-sandbox',
        '--disable-gpu',
        `--user-data-dir=${join(dir, 'profile')}`,
        '--virtual-time-budget=10000',
        '--dump-dom',
        `file://${file}`,
      ],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const json = /<pre id="out">([^<]*)<\/pre>/.exec(dom)?.[1] ?? '';
    return JSON.parse(json.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// In CI a missing browser fails the suite; locally without Chrome it skips.
(CHROME || process.env.CI ? describe : describe.skip)(
  'help and policy pages fit a phone screen (browser layout)',
  () => {
    const fits = <P extends string>(
      pages: P[],
      render: (p: P) => string,
      widths = WIDTHS,
    ): void => {
      expect(CHROME).toBeDefined();
      const rows = measure(pages, render, widths);
      expect(rows).toHaveLength(pages.length * widths.length);
      const tooWide = rows.filter(([, docWidth, viewport]) => docWidth > viewport);
      expect(tooWide).toEqual([]);
      // The frames really are phone-sized (a broken harness would pass the check above).
      expect(rows.map(([, , viewport]) => viewport)).toEqual(pages.flatMap(() => widths));
    };

    it('no /help route is wider than the screen at 390, 360, 300 or 277 px', () => {
      fits(PAGES, renderHelpPage);
    }, 90_000);

    it('no policy page is wider than the screen at 390, 360, 300 or 277 px', () => {
      fits(TRUST, renderTrustPage);
    }, 90_000);

    it('at 200% text no /help route is wider than the screen at 390, 360 or 320 px', () => {
      fits(PAGES, (p) => doubled(renderHelpPage(p)), LARGE_TEXT_WIDTHS);
    }, 90_000);

    it('at 200% text no policy page is wider than the screen at 390, 360 or 320 px', () => {
      fits(TRUST, (p) => doubled(renderTrustPage(p)), LARGE_TEXT_WIDTHS);
    }, 90_000);
  },
);
