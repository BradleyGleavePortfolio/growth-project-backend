import { renderHelpPage, SUPPORT_EMAIL } from '../src/public-pages/help-pages.html';

describe('public help support channels', () => {
  it('points at email only: the in-app support chat is off', () => {
    const html = renderHelpPage('contact');
    expect(html).not.toMatch(/\bchat\b/i);
    expect(html).toContain(SUPPORT_EMAIL);
    expect(html).toContain(`href="mailto:${SUPPORT_EMAIL}"`);
    expect(html).not.toContain('Email is the only support channel today');
  });

  it('does not promise a phone line or round-the-clock response', () => {
    const html = renderHelpPage('contact');
    expect(html).toContain('There is no phone line.');
    expect(renderHelpPage('support')).toContain('We do not run a 24/7 desk.');
  });
});
