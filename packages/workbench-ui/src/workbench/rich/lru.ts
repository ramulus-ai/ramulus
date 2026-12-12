// LRU bounded by both entry count and an optional content budget.
export class LruCache<K, V> {
  private readonly map = new Map<K, { value: V; weight: number }>();
  private weight = 0;

  private readonly max: number;
  private readonly maxWeight: number;
  private readonly measure: (key: K, value: V) => number;

  constructor(max: number, maxWeight = Infinity, measure: (key: K, value: V) => number = () => 1) {
    this.max = Math.max(1, max);
    this.maxWeight = maxWeight;
    this.measure = measure;
  }

  get(key: K): V | undefined {
    const row = this.map.get(key);
    if (!row) return undefined;
    this.map.delete(key);
    this.map.set(key, row);
    return row.value;
  }

  set(key: K, value: V): void {
    const old = this.map.get(key);
    if (old) {
      this.weight -= old.weight;
      this.map.delete(key);
    }
    const weight = this.measure(key, value);
    if (weight > this.maxWeight) return;
    this.map.set(key, { value, weight });
    this.weight += weight;
    for (const [oldest, row] of this.map) {
      if (this.map.size <= this.max && this.weight <= this.maxWeight) break;
      this.map.delete(oldest);
      this.weight -= row.weight;
    }
  }

  clear(): void {
    this.map.clear();
    this.weight = 0;
  }
}

/** Budget source and rendered output at two bytes per UTF-16 code unit. */
export function textRenderCache(max: number, bytes: number) {
  return new LruCache<string, string>(max, bytes, (key, value) => 2 * (key.length + value.length));
}
