export interface CachedPageBitmap {
  bitmap: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
}

type Store = Map<string, CachedPageBitmap>;

/** Only detached pages consume the cache budget. Mounted pages own their canvases. */
export class PdfBitmapCache {
  private readonly documents = new WeakMap<object, Store>();
  private readonly ages = new Map<CachedPageBitmap, { store: Store; key: string; bytes: number }>();
  private bytes = 0;

  private readonly budget: number;
  private readonly perDocument: number;
  constructor(budget: number, perDocument: number) {
    this.budget = budget;
    this.perDocument = perDocument;
  }

  entries(doc: object) {
    return this.documents.get(doc)?.entries();
  }

  get(doc: object, key: string) {
    const entry = this.documents.get(doc)?.get(key);
    if (!entry) return;
    const record = this.ages.get(entry);
    if (record) {
      this.ages.delete(entry);
      this.ages.set(entry, record);
      record.store.delete(key);
      record.store.set(key, entry);
    }
    return entry;
  }

  /** Transfer ownership to the mounted page without clearing its pixels. */
  take(doc: object, key: string) {
    const entry = this.documents.get(doc)?.get(key);
    if (entry) this.detach(entry);
    return entry;
  }

  put(doc: object, key: string, entry: CachedPageBitmap) {
    const store = this.documents.get(doc) ?? new Map<string, CachedPageBitmap>();
    this.documents.set(doc, store);
    const existing = store.get(key);
    if (existing === entry) return true;
    const bytes = entry.bitmap.width * entry.bitmap.height * 4;
    if (!bytes || bytes > this.budget) return false;
    if (existing) this.release(existing);
    this.bytes += bytes;
    store.set(key, entry);
    this.ages.set(entry, { store, key, bytes });
    while (store.size > this.perDocument) {
      const oldest = store.values().next().value;
      if (!oldest) break;
      this.release(oldest);
    }
    while (this.bytes > this.budget) {
      const oldest = this.ages.keys().next().value;
      if (!oldest) break;
      this.release(oldest);
    }
    return store.get(key) === entry;
  }

  clear(doc: object) {
    const store = this.documents.get(doc);
    if (!store) return;
    for (const entry of store.values()) this.release(entry);
    this.documents.delete(doc);
  }

  private detach(entry: CachedPageBitmap) {
    const record = this.ages.get(entry);
    if (!record) return;
    record.store.delete(record.key);
    this.ages.delete(entry);
    this.bytes -= record.bytes;
  }

  private release(entry: CachedPageBitmap) {
    this.detach(entry);
    entry.bitmap.width = 0;
    entry.bitmap.height = 0;
  }
}
