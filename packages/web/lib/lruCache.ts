export class LRUCache<K, V> {
  private cache: Map<string, { value: V; key: K }>;
  private maxSize: number;
  private newest: { value: V; key: K } | undefined;

  constructor(maxSize: number = 50) {
    this.cache = new Map();
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const keyStr = this.serialize(key);
    const item = this.cache.get(keyStr);

    if (!item) {
      return undefined;
    }

    if (item !== this.newest) {
      this.cache.delete(keyStr);
      this.cache.set(keyStr, item);
      this.newest = item;
    }

    return item.value;
  }

  set(key: K, value: V): void {
    const keyStr = this.serialize(key);

    this.cache.delete(keyStr);

    if (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }

    const item = { value, key };
    this.cache.set(keyStr, item);
    this.newest = item;
  }

  clear(): void {
    this.cache.clear();
    this.newest = undefined;
  }

  size(): number {
    return this.cache.size;
  }

  // A string key is its own identity; stringifying it would copy and escape
  // every character on each lookup (message bodies run to kilobytes).
  private serialize(key: K): string {
    return typeof key === "string" ? key : JSON.stringify(key);
  }
}
