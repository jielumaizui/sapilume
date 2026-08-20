import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function matchesSecret(left: string, right: string): boolean {
  return timingSafeEqual(sha256(left), sha256(right));
}

/**
 * Installation-scoped, no-content bootstrap for browser sessions. A local
 * launcher proves possession of the installation credential and receives a
 * short-lived, one-time ticket. Ordinary loopback clients cannot mint one.
 */
export class WebSessionBootstrap {
  private readonly tickets = new Map<string, number>();

  constructor(
    private readonly installationCredential: string,
    private readonly ticketTtlMs: number,
  ) {}

  issueOpenTicket(providedCredential: string | undefined): string | null {
    if (
      providedCredential === undefined ||
      !matchesSecret(providedCredential, this.installationCredential)
    ) {
      return null;
    }
    this.prune();
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(
      createHash('sha256').update(ticket).digest('hex'),
      Date.now() + this.ticketTtlMs,
    );
    return ticket;
  }

  consumeOpenTicket(ticket: unknown): boolean {
    if (typeof ticket !== 'string' || ticket.length === 0) {
      return false;
    }
    this.prune();
    const key = createHash('sha256').update(ticket).digest('hex');
    const expiresAtMs = this.tickets.get(key);
    this.tickets.delete(key);
    return expiresAtMs !== undefined && expiresAtMs > Date.now();
  }

  invalidateTickets(): void {
    this.tickets.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [ticketHash, expiresAtMs] of this.tickets) {
      if (expiresAtMs <= now) {
        this.tickets.delete(ticketHash);
      }
    }
  }
}

export function openTicketUrl(canonicalAddress: string, ticket: string): string {
  const url = new URL(canonicalAddress);
  url.searchParams.set('sapilume-open', randomBytes(12).toString('base64url'));
  url.hash = `sapilume-bootstrap=${encodeURIComponent(ticket)}`;
  return url.href;
}
