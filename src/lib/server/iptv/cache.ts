import { and, eq, like, lt } from 'drizzle-orm';
import type { DB } from '../db';
import { iptvCache } from '../db/schema';

/**
 * What the IPTV provider sent, kept in the database (and in memory), so pages are served without
 * waiting for the provider. Entries are refreshed every night (see `refreshCatalogue`); details of
 * single titles also when they are older than their `maxAge` when looked at. A refresh that fails
 * (or brings nothing usable) keeps the previous copy.
 */
export type Cached = { value: unknown; fetchedAt: number };

const memory = new Map<string, Cached>();
const inflight = new Map<string, Promise<Cached>>();
/** Goes up whenever an entry changes, so values derived from entries know to recompute. */
let version = 0;

export function cacheVersion() {
	return version;
}

/** For tests. */
export function clearIptvMemory() {
	memory.clear();
	inflight.clear();
	version++;
}

function stored(db: DB, key: string): Cached | null {
	const row = db.select().from(iptvCache).where(eq(iptvCache.key, key)).get();
	if (!row) return null;
	try {
		return { value: JSON.parse(row.value), fetchedAt: row.fetchedAt };
	} catch {
		return null;
	}
}

/**
 * Asks the provider again and stores the answer if `usable` accepts it. One request per key at a
 * time; returns the entry now cached (the old one if the new answer wasn't stored).
 */
export function refresh(
	db: DB,
	key: string,
	fetch: () => Promise<unknown>,
	usable: (value: unknown) => boolean = () => true
): Promise<Cached> {
	const running = inflight.get(key);
	if (running) return running;
	const task = (async () => {
		try {
			const value = await fetch();
			if (!usable(value)) throw new Error('unusable answer');
			const entry = { value, fetchedAt: Date.now() };
			const json = JSON.stringify(value);
			db.insert(iptvCache)
				.values({ key, value: json, fetchedAt: entry.fetchedAt })
				.onConflictDoUpdate({
					target: iptvCache.key,
					set: { value: json, fetchedAt: entry.fetchedAt }
				})
				.run();
			memory.set(key, entry);
			version++;
			return entry;
		} catch (error) {
			const old = memory.get(key) ?? stored(db, key);
			if (old) return old;
			throw error;
		} finally {
			inflight.delete(key);
		}
	})();
	inflight.set(key, task);
	return task;
}

/**
 * The cached answer for `key`: from memory, else the database, else the provider (waited for only
 * then). Older than `maxAge`, it is refreshed in the background and served meanwhile.
 */
export async function cached(
	db: DB,
	key: string,
	fetch: () => Promise<unknown>,
	options: { maxAge?: number; usable?: (value: unknown) => boolean } = {}
): Promise<Cached> {
	let entry = memory.get(key) ?? null;
	if (!entry) {
		entry = stored(db, key);
		if (entry) memory.set(key, entry);
	}
	if (!entry) return refresh(db, key, fetch, options.usable);
	if (options.maxAge !== undefined && Date.now() - entry.fetchedAt > options.maxAge) {
		void refresh(db, key, fetch, options.usable).catch(() => {});
	}
	return entry;
}

/** The cached answer for `key` if there is one (the provider isn't asked). */
export function peek(db: DB, key: string): Cached | null {
	let entry = memory.get(key) ?? null;
	if (!entry) {
		entry = stored(db, key);
		if (entry) memory.set(key, entry);
	}
	return entry;
}

/** Forgets entries whose key starts with `prefix` and that are older than `before`. */
export function prune(db: DB, prefix: string, before: number) {
	db.delete(iptvCache)
		.where(and(like(iptvCache.key, `${prefix}%`), lt(iptvCache.fetchedAt, before)))
		.run();
	for (const [key, entry] of memory) {
		if (key.startsWith(prefix) && entry.fetchedAt < before) memory.delete(key);
	}
}

/** Milliseconds until the next `hour`:00 (server time). */
export function untilHour(hour: number, now = new Date()) {
	const next = new Date(now);
	next.setHours(hour, 0, 0, 0);
	if (next <= now) next.setDate(next.getDate() + 1);
	return next.getTime() - now.getTime();
}
