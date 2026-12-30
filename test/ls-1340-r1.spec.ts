// LS-1340 round 1 (LS lens), growth-project-backend#1340 at 971b6143.
// Two sentences on the privacy pages that today's code breaks. Each case is red
// at that head and turns green with the smallest true words.
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';

/** The list items and paragraphs of one section, as the reader sees them. */
function lines(page: TrustPage, heading: string): string[] {
  const html = renderTrustPage(page);
  const start = html.indexOf(`<h2>${heading}</h2>`);
  expect(start).toBeGreaterThan(0);
  const body = html.slice(start, html.indexOf('</section>', start));
  return [...body.matchAll(/<(li|p)>([\s\S]*?)<\/\1>/g)].map((m) =>
    m[2]
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

describe('B1: who gets a direct message, and who hears a voice note', () => {
  // A client can write to another member (src/community/dms/community-dms.service.ts:196-270)
  // and everyone in a space hears a voice note left there (community-voice.service.ts).
  it('/consumer-health-privacy counts both as health data, then says it shares "only as follows"', () => {
    const collected = lines('consumer-health', 'Categories we collect and why').join(' ');
    expect(collected).toMatch(/direct message or voice note/);
    const shared = lines('consumer-health', 'Categories we share');
    expect(shared[0]).toBe('We share the health data described above only as follows:');
    const list = shared.slice(1).join(' ');
    expect(list).toMatch(/direct messages?/i);
    expect(list).toMatch(/voice notes?/i);
  });

  it('/privacy "Who can see your data" names both, as "What we collect" does', () => {
    expect(lines('privacy', 'What we collect').join(' ')).toMatch(
      /direct messages and voice notes/,
    );
    const seen = lines('privacy', 'Who can see your data').join(' ');
    expect(seen).toMatch(/direct messages?/i);
    expect(seen).toMatch(/voice notes?/i);
  });
});

it('B2: the picture companies are not under "processes it on our behalf"', () => {
  // The phone asks them directly. No agreement with them is on file
  // (docs/soc2/policies/vendor-management-policy.md:72-83) and a deletion never
  // reaches them (src/account-deletion/account-deletion.vendors.ts:38).
  const [intro, ...list] = lines('privacy', 'Service providers');
  const promised = /Each .*processes it on our behalf/.test(intro);
  const pictures = list.filter((l) => /Unsplash/.test(l));
  const underThePromise = promised
    ? pictures.filter((l) => !/\bown (?:privacy )?(?:policy|policies|terms|rules)\b/i.test(l))
    : [];
  expect(underThePromise).toEqual([]);
});
