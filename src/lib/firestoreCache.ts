import { collection, doc, getDoc, getDocFromCache, getDocs, getDocsFromCache, limit, query, Query, QueryConstraint } from 'firebase/firestore';
import { db } from './firebase';

const DEFAULT_LIMIT = 500;
const REFERENCE_TTL_MS = 60 * 60 * 1000; // 60 minutes for stores, staff, suppliers, companies, sales_apps
const DEFAULT_TTL_MS = 15 * 60 * 1000; // 15 minutes for transactional collections
const CACHE_STORAGE_PREFIX = 'budgetsystem:cache:';

const REFERENCE_COLLECTIONS = new Set(['stores', 'staff', 'suppliers', 'companies', 'sales_apps']);

export type CachedEntry<T = any> = {
  expiresAt: number;
  rows: T[];
  hitLimit?: boolean;
};

export interface FetchCollectionOptions<T = any> {
  limitCount?: number;
  ttlMs?: number;
  fallbackConstraints?: QueryConstraint[];
  clientFilter?: (row: T) => boolean;
}

const cache = new Map<string, CachedEntry>();
const inFlight = new Map<string, Promise<any>>();

function getDefaultTtl(collectionName: string, ttlMs?: number): number {
  if (typeof ttlMs === 'number') return ttlMs;
  return REFERENCE_COLLECTIONS.has(collectionName) ? REFERENCE_TTL_MS : DEFAULT_TTL_MS;
}

function readStorageEntry<T = any>(storageKey: string): CachedEntry<T> | null {
  try {
    const persisted = localStorage.getItem(storageKey);
    if (!persisted) return null;
    const entry = JSON.parse(persisted) as CachedEntry<T>;
    if (entry && entry.expiresAt > Date.now()) {
      return entry;
    }
  } catch {
    /* Storage may be disabled or malformed; ignore. */
  }
  return null;
}

function writeStorageEntry(storageKey: string, entry: CachedEntry) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(entry));
  } catch {
    /* Storage may be full or disabled; in-memory cache remains active. */
  }
}

export function getFreshCachedRows<T = any>(collectionName: string, key: string): CachedEntry<T> | null {
  const cacheKey = `${collectionName}:${key}`;
  const mem = cache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now() && Array.isArray(mem.rows)) {
    return mem as CachedEntry<T>;
  }
  const stored = readStorageEntry<T>(`${CACHE_STORAGE_PREFIX}${cacheKey}`);
  if (stored && Array.isArray(stored.rows)) {
    cache.set(cacheKey, stored);
    return stored;
  }
  return null;
}

function tryDeriveFromAllCache<T = any>(collectionName: string, key: string): T[] | null {
  if (collectionName === 'stores' && key.startsWith('name:')) {
    const storeName = key.slice('name:'.length);
    const allEntry = getFreshCachedRows<any>('stores', 'all');
    if (allEntry && !allEntry.hitLimit) {
      return allEntry.rows.filter((s: any) => s.name === storeName) as T[];
    }
  }
  if (collectionName === 'staff' && key.startsWith('store:')) {
    const storeId = key.slice('store:'.length);
    const allEntry = getFreshCachedRows<any>('staff', 'all');
    if (allEntry && !allEntry.hitLimit) {
      return allEntry.rows.filter((s: any) => s.storeId === storeId) as T[];
    }
  }
  if (collectionName === 'schedules' && key.startsWith('store:')) {
    const rest = key.slice('store:'.length);
    const lastColon = rest.lastIndexOf(':');
    if (lastColon > 0) {
      const storeId = rest.slice(0, lastColon);
      const period = rest.slice(lastColon + 1); // YYYY-MM
      const allEntry = getFreshCachedRows<any>('schedules', `all:${period}`);
      if (allEntry && !allEntry.hitLimit) {
        return allEntry.rows.filter((s: any) => s.storeId === storeId) as T[];
      }
    }
  }
  if (collectionName === 'sales') {
    const parts = key.split(':');
    if (parts.length === 3) {
      const [scope, startDate, endDate] = parts;
      const startYear = startDate.slice(0, 4);
      const endYear = endDate.slice(0, 4);
      if (startYear && startYear === endYear) {
        const yearEntry = getFreshCachedRows<any>('sales', `${scope}:${startYear}`);
        if (yearEntry && !yearEntry.hitLimit) {
          return yearEntry.rows.filter((s: any) => s.date >= startDate && s.date <= endDate) as T[];
        }
        if (scope !== 'all') {
          const allYearEntry = getFreshCachedRows<any>('sales', `all:${startYear}`);
          if (allYearEntry && !allYearEntry.hitLimit) {
            return allYearEntry.rows.filter(
              (s: any) => s.storeId === scope && s.date >= startDate && s.date <= endDate
            ) as T[];
          }
        }
      }
    }
  }
  return null;
}

export function getCachedRows<T = any>(
  key: string,
  load: () => Promise<T[] | { rows: T[]; hitLimit?: boolean }>,
  force = false,
  ttlMs = DEFAULT_TTL_MS
): Promise<T[]> {
  const cached = cache.get(key);
  if (!force && cached && cached.expiresAt > Date.now() && Array.isArray(cached.rows)) {
    return Promise.resolve(cached.rows as T[]);
  }
  if (!force) {
    const entry = readStorageEntry<T>(`${CACHE_STORAGE_PREFIX}${key}`);
    if (entry && Array.isArray(entry.rows)) {
      cache.set(key, entry);
      return Promise.resolve(entry.rows as T[]);
    }
  }
  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T[]>;
  const request = load()
    .then(result => {
      const rows = Array.isArray(result) ? result : result.rows;
      const hitLimit = Array.isArray(result) ? false : Boolean(result.hitLimit);
      const entry: CachedEntry<T> = { rows, expiresAt: Date.now() + ttlMs, hitLimit };
      cache.set(key, entry);
      writeStorageEntry(`${CACHE_STORAGE_PREFIX}${key}`, entry);
      return rows;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

export function invalidateCache(key?: string) {
  if (key) {
    cache.delete(key);
    try { localStorage.removeItem(`${CACHE_STORAGE_PREFIX}${key}`); } catch {}
  } else {
    cache.clear();
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const storageKey = localStorage.key(i);
        if (storageKey?.startsWith(CACHE_STORAGE_PREFIX)) localStorage.removeItem(storageKey);
      }
    } catch {}
  }
}

export function invalidateCollectionCache(collectionName: string) {
  const prefix = `${collectionName}:`;
  const docPrefix = `doc:${collectionName}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix) || key.startsWith(docPrefix)) cache.delete(key);
  }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const storageKey = localStorage.key(i);
      if (
        storageKey?.startsWith(`${CACHE_STORAGE_PREFIX}${prefix}`) ||
        storageKey?.startsWith(`${CACHE_STORAGE_PREFIX}${docPrefix}`)
      ) {
        localStorage.removeItem(storageKey);
      }
    }
  } catch {}
}

function getAllCollectionCacheKeys(collectionName: string): string[] {
  const prefix = `${collectionName}:`;
  const keys = new Set<string>();
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) keys.add(key);
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i);
      if (storageKey?.startsWith(`${CACHE_STORAGE_PREFIX}${prefix}`)) {
        keys.add(storageKey.slice(CACHE_STORAGE_PREFIX.length));
      }
    }
  } catch {}
  return Array.from(keys);
}

function loadEntryForMutation(cacheKey: string): CachedEntry | null {
  const mem = cache.get(cacheKey);
  if (mem && Array.isArray(mem.rows)) return mem;
  const stored = readStorageEntry(`${CACHE_STORAGE_PREFIX}${cacheKey}`);
  if (stored && Array.isArray(stored.rows)) {
    cache.set(cacheKey, stored);
    return stored;
  }
  return null;
}

export function upsertCachedRows(
  collectionName: string,
  rowsToUpsert: any[],
  matchesSubkey?: (subkey: string, row: any) => boolean
) {
  if (!rowsToUpsert.length) return;
  const prefix = `${collectionName}:`;
  const allKeys = getAllCollectionCacheKeys(collectionName);
  const idsToReplace = new Set(rowsToUpsert.map(r => r?.id).filter(Boolean));

  for (const cacheKey of allKeys) {
    const entry = loadEntryForMutation(cacheKey);
    if (!entry) continue;
    const subkey = cacheKey.slice(prefix.length);
    const filtered = entry.rows.filter(item => !idsToReplace.has(item?.id));
    const additions = rowsToUpsert.filter(row => !matchesSubkey || matchesSubkey(subkey, row));
    const nextEntry: CachedEntry = { ...entry, rows: [...filtered, ...additions] };
    cache.set(cacheKey, nextEntry);
    writeStorageEntry(`${CACHE_STORAGE_PREFIX}${cacheKey}`, nextEntry);
  }
}

export function upsertCachedRow(
  collectionName: string,
  row: any,
  matchesSubkey?: (subkey: string, row: any) => boolean
) {
  upsertCachedRows(collectionName, [row], matchesSubkey);
}

export function removeCachedRows(
  collectionName: string,
  predicate: (item: any, subkey: string) => boolean
) {
  const prefix = `${collectionName}:`;
  const allKeys = getAllCollectionCacheKeys(collectionName);
  for (const cacheKey of allKeys) {
    const entry = loadEntryForMutation(cacheKey);
    if (!entry) continue;
    const subkey = cacheKey.slice(prefix.length);
    const nextRows = entry.rows.filter(item => !predicate(item, subkey));
    if (nextRows.length !== entry.rows.length) {
      const nextEntry: CachedEntry = { ...entry, rows: nextRows };
      cache.set(cacheKey, nextEntry);
      writeStorageEntry(`${CACHE_STORAGE_PREFIX}${cacheKey}`, nextEntry);
    }
  }
}

export function removeCachedRow(collectionName: string, id: string) {
  removeCachedRows(collectionName, item => item?.id === id);
}

export function updateCachedCollection(collectionName: string, row: any | null, id?: string) {
  if (row) {
    upsertCachedRow(collectionName, id ? { ...row, id } : row);
  } else if (id) {
    removeCachedRow(collectionName, id);
  }
}

async function runQueryWithOfflineFallback(q: Query) {
  try {
    return await getDocs(q);
  } catch (serverError) {
    try {
      const cachedSnap = await getDocsFromCache(q);
      if (cachedSnap.docs.length > 0) return cachedSnap;
      throw serverError;
    } catch {
      throw serverError;
    }
  }
}

function isMissingIndexError(error: any): boolean {
  const code = String(error?.code || '').toLowerCase();
  const msg = String(error?.message || '').toLowerCase();
  return code === 'failed-precondition' || msg.includes('requires an index');
}

export function fetchCollection<T = any>(
  name: string,
  constraints: QueryConstraint[] = [],
  key = 'all',
  force = false,
  options: FetchCollectionOptions<T> = {}
) {
  const cacheKey = `${name}:${key}`;
  const limitCount = options.limitCount ?? DEFAULT_LIMIT;
  const ttlMs = getDefaultTtl(name, options.ttlMs);

  if (!force) {
    const derived = tryDeriveFromAllCache<T>(name, key);
    if (derived !== null) {
      return Promise.resolve(derived);
    }
  }

  return getCachedRows<T>(
    cacheKey,
    async () => {
      const base = collection(db, name);
      const q: Query = query(base, ...constraints, limit(limitCount));
      let snapshot;
      let usedClientFilter = false;
      try {
        snapshot = await runQueryWithOfflineFallback(q);
      } catch (err) {
        if (options.fallbackConstraints && isMissingIndexError(err)) {
          const fallbackQuery: Query = query(base, ...options.fallbackConstraints, limit(limitCount));
          snapshot = await runQueryWithOfflineFallback(fallbackQuery);
          usedClientFilter = true;
        } else {
          throw err;
        }
      }
      const hitLimit = snapshot.docs.length >= limitCount;
      let rows = snapshot.docs.map(d => ({ id: d.id, ...d.data() })) as T[];
      if (usedClientFilter && options.clientFilter) {
        rows = rows.filter(options.clientFilter);
      }
      return { rows, hitLimit };
    },
    force,
    ttlMs
  );
}

export function fetchDocCached<T = any>(
  collectionName: string,
  docId: string,
  force = false,
  ttlMs = DEFAULT_TTL_MS
): Promise<T | null> {
  const cacheKey = `doc:${collectionName}:${docId}`;
  const cached = cache.get(cacheKey);
  if (!force && cached && cached.expiresAt > Date.now()) {
    return Promise.resolve((cached.rows[0] as T) ?? null);
  }
  if (!force) {
    const stored = readStorageEntry<T>(`${CACHE_STORAGE_PREFIX}${cacheKey}`);
    if (stored && Array.isArray(stored.rows)) {
      cache.set(cacheKey, stored);
      return Promise.resolve((stored.rows[0] as T) ?? null);
    }
  }
  const pending = inFlight.get(cacheKey);
  if (pending) return pending as Promise<T | null>;

  const request = (async () => {
    const ref = doc(db, collectionName, docId);
    let snap;
    try {
      snap = await getDoc(ref);
    } catch (serverError) {
      try {
        snap = await getDocFromCache(ref);
      } catch {
        throw serverError;
      }
    }
    const data = snap.exists() ? ({ id: snap.id, ...snap.data() } as T) : null;
    const entry: CachedEntry<T> = { rows: data ? [data] : [], expiresAt: Date.now() + ttlMs };
    cache.set(cacheKey, entry);
    writeStorageEntry(`${CACHE_STORAGE_PREFIX}${cacheKey}`, entry);
    return data;
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, request);
  return request;
}

export function setDocCache<T = any>(collectionName: string, docId: string, data: T | null, ttlMs = DEFAULT_TTL_MS) {
  const cacheKey = `doc:${collectionName}:${docId}`;
  const entry: CachedEntry<T> = { rows: data ? [data] : [], expiresAt: Date.now() + ttlMs };
  cache.set(cacheKey, entry);
  writeStorageEntry(`${CACHE_STORAGE_PREFIX}${cacheKey}`, entry);
}
