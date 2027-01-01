import { readFileSync } from 'fs';
import { join } from 'path';
import { PATH_METADATA } from '@nestjs/common/constants';
import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import { renderHelpPage } from '../src/public-pages/help-pages.html';
import { renderTrustPage } from '../src/public-pages/trust-pages.html';
import { ROMAN_SAFETY_TEMPLATES } from '../src/roman/guardrails/safety-router';

// ROMAN-SAFETY-PAGE: /roman-safety says what Roman is and what he answers in a crisis. The page
// follows the fixed answers in safety-router.ts: when they change, these cases fail.

const LINK = '<a href="/roman-safety">Roman and your safety</a>';

const textOf = (html: string): string =>
  html
    .slice(html.indexOf('<h1>'), html.indexOf('<footer'))
    .replace(/<p class="reviewed">[^<]*<\/p>/, '')
    .split(/<[^>]*>/)
    .join(' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const section = (html: string, heading: string): string => {
  const start = html.indexOf(`<h2>${heading}</h2>`);
  expect(start).toBeGreaterThan(0);
  return html.slice(start, html.indexOf('</section>', start));
};

describe('/roman-safety', () => {
  it('is a public page on the bare path, in the look of the trust pages, of 200 words at most', () => {
    const sent: { status?: number; body?: string; type?: string } = {};
    const res = {
      setHeader: (k: string, v: string) => {
        if (k === 'Content-Type') sent.type = v;
      },
      status(code: number) {
        sent.status = code;
        return this;
      },
      send(body: string) {
        sent.body = body;
      },
    };
    new PublicPagesController().romanSafety(
      res as unknown as Parameters<PublicPagesController['romanSafety']>[0],
    );
    expect(sent.status).toBe(200);
    expect(sent.type).toMatch(/text\/html/);
    expect(sent.body).toContain('<nav class="trust-nav">');
    expect(Reflect.getMetadata(PATH_METADATA, PublicPagesController.prototype.romanSafety)).toBe(
      'roman-safety',
    );
    const main = readFileSync(join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toContain("'roman-safety',");
    expect(textOf(sent.body ?? '').split(' ').length).toBeLessThanOrEqual(200);
  });

  it('says what the fixed answers say: 988 first for self-harm, 911 for an emergency, a doctor today', () => {
    const text = textOf(renderTrustPage('roman-safety'));
    expect(ROMAN_SAFETY_TEMPLATES.self_harm).toMatch(
      /call or text 988 .*If you are in immediate danger, call 911/,
    );
    expect(text).toContain('call or text 988, and call 911 if you are in immediate danger');
    expect(ROMAN_SAFETY_TEMPLATES.emergency).toMatch(
      /^Please stop what you are doing and call 911 now, or your local emergency number/,
    );
    expect(text).toContain('stop and call 911 now, or your local emergency number');
    expect(ROMAN_SAFETY_TEMPLATES.urgent_symptoms).toMatch(
      /Contact your doctor or prescriber today\. If symptoms are severe, call 911/,
    );
    expect(text).toContain(
      'contact your doctor or prescriber today, and call 911 if the symptoms are severe',
    );
  });

  it('is linked from the support page and from "Roman and AI" on the privacy page', () => {
    expect(section(renderHelpPage('support'), 'How fast we respond')).toContain(LINK);
    expect(section(renderTrustPage('privacy'), 'Roman and AI')).toContain(LINK);
  });
});
