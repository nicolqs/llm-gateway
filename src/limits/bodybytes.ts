/** Counts the bytes of request bodies held in memory, in total and per account, so large ones cannot exhaust the object. */
export class BodyBudget {
  private total = 0;
  private accounts = new Map<string, number>();
  private maxTotal: number;
  private maxPerAccount: number;

  constructor(maxTotal: number, maxPerAccount: number) {
    this.maxTotal = maxTotal;
    this.maxPerAccount = maxPerAccount;
  }

  take(accountId: string, bytes: number): BodyHold | undefined {
    if (this.total + bytes > this.maxTotal || this.used(accountId) + bytes > this.maxPerAccount) return undefined;
    this.add(accountId, bytes);
    return new BodyHold(bytes, (delta) => this.add(accountId, delta));
  }

  used(accountId: string): number {
    return this.accounts.get(accountId) ?? 0;
  }

  private add(accountId: string, delta: number): void {
    this.total += delta;
    const n = this.used(accountId) + delta;
    if (n > 0) this.accounts.set(accountId, n);
    else this.accounts.delete(accountId);
  }
}

export class BodyHold {
  /** Set when the response is a stream: the stream releases the hold when it ends. */
  streaming = false;
  private bytes: number;
  private add: (delta: number) => void;

  constructor(bytes: number, add: (delta: number) => void) {
    this.bytes = bytes;
    this.add = add;
  }

  shrink(bytes: number): void {
    if (bytes >= this.bytes) return;
    this.add(bytes - this.bytes);
    this.bytes = bytes;
  }

  release(): void {
    this.shrink(0);
  }
}
