import type { PortableArchiveRelationshipIndex } from './portable-archive-semantic-base.js';

export class PortableArchiveRelationshipMap<T> {
  constructor(
    private readonly index: PortableArchiveRelationshipIndex,
    private readonly kind: string,
  ) {}

  has(key: string): boolean {
    return this.index.get(this.kind, key) !== undefined;
  }

  get(key: string): T | undefined {
    return this.index.get(this.kind, key) as T | undefined;
  }

  set(key: string, value: T): void {
    this.index.put(this.kind, key, value);
  }

  replace(key: string, value: T): void {
    this.index.replace(this.kind, key, value);
  }

  *values(): IterableIterator<T> {
    for (const [, value] of this.index.entries(this.kind)) yield value as T;
  }

  *entries(): IterableIterator<[string, T]> {
    for (const [key, value] of this.index.entries(this.kind)) yield [key, value as T];
  }

  *[Symbol.iterator](): IterableIterator<[string, T]> {
    yield* this.entries();
  }
}

export class PortableArchiveRelationshipList<T> {
  private count = 0;

  constructor(
    private readonly index: PortableArchiveRelationshipIndex,
    private readonly kind: string,
  ) {}

  push(value: T): void {
    const key = String(this.count).padStart(9, '0');
    this.index.put(this.kind, key, value);
    this.count += 1;
  }

  *values(): IterableIterator<T> {
    for (const [, value] of this.index.entries(this.kind)) yield value as T;
  }

  *[Symbol.iterator](): IterableIterator<T> {
    yield* this.values();
  }
}
