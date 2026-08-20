import { describe, expect, it } from 'vitest';
import { openTicketUrl } from './web-session-bootstrap.js';

describe('Control Center open-ticket URL', () => {
  it('forces each launch through a new document without exposing the ticket outside the fragment', () => {
    const first = new URL(openTicketUrl('http://127.0.0.1:41189/', 'one-time-ticket'));
    const second = new URL(openTicketUrl('http://127.0.0.1:41189/', 'one-time-ticket'));

    expect(first.origin).toBe('http://127.0.0.1:41189');
    expect(first.pathname).toBe('/');
    expect(first.searchParams.get('sapilume-open')).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(first.search).not.toContain('one-time-ticket');
    expect(first.hash).toBe('#sapilume-bootstrap=one-time-ticket');
    expect(second.search).not.toBe(first.search);
  });
});
