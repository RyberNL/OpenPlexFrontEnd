import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { eq, inArray } from 'drizzle-orm';
import type { MediaItem } from '#lib/plex-types.js';
import type { DB } from '../db';
import { appSettings, imdbRatings, iptvImdb } from '../db/schema';

/** IMDb's daily ratings of every title it rates (non-commercial use, see imdb.com/interfaces). */
export const RATINGS_URL = 'https://datasets.imdbws.com/title.ratings.tsv.gz';
const SYNCED_KEY = 'imdb.ratingsSyncedAt';
/** IMDb publishes the file daily. */
export const RATINGS_MAX_AGE = 24 * 3600_000;

/**
 * Replaces the stored ratings with IMDb's current file (about 1.5 million titles), read as it
 * downloads. Returns how many ratings were stored.
 */
export async function syncImdbRatings(db: DB, url = RATINGS_URL, now = Date.now()) {
	const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
	if (!response.ok || !response.body) throw new Error(`IMDb ratings: HTTP ${response.status}`);
	const lines = createInterface({
		input: Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(
			createGunzip()
		),
		crlfDelay: Infinity
	});
	const sqlite = db.$client;
	sqlite.exec(
		'CREATE TEMP TABLE IF NOT EXISTS imdb_ratings_new (tconst TEXT PRIMARY KEY, rating REAL NOT NULL, votes INTEGER NOT NULL)'
	);
	sqlite.exec('DELETE FROM imdb_ratings_new');
	const insert = sqlite.prepare('INSERT OR REPLACE INTO imdb_ratings_new VALUES (?, ?, ?)');
	const insertMany = sqlite.transaction((rows: [string, number, number][]) => {
		for (const row of rows) insert.run(...row);
	});
	let batch: [string, number, number][] = [];
	let count = 0;
	let header = true;
	for await (const line of lines) {
		if (header) {
			header = false;
			if (line.startsWith('tconst')) continue;
		}
		const [tconst, rating, votes] = line.split('\t');
		const value = Number(rating);
		if (!/^tt\d+$/.test(tconst) || !Number.isFinite(value)) continue;
		batch.push([tconst, value, Number(votes) || 0]);
		if (batch.length >= 20_000) {
			insertMany(batch);
			count += batch.length;
			batch = [];
		}
	}
	insertMany(batch);
	count += batch.length;
	// A truncated download must not wipe the ratings.
	if (count < 1000 && url === RATINGS_URL) throw new Error(`IMDb ratings: only ${count} rows`);
	sqlite.transaction(() => {
		sqlite.exec('DELETE FROM imdb_ratings');
		sqlite.exec('INSERT INTO imdb_ratings SELECT * FROM imdb_ratings_new');
		sqlite.exec('DELETE FROM imdb_ratings_new');
	})();
	imdbChanged();
	const value = String(now);
	db.insert(appSettings)
		.values({ key: SYNCED_KEY, value })
		.onConflictDoUpdate({ target: appSettings.key, set: { value } })
		.run();
	return count;
}

/** When the ratings were last fetched (0: never). */
export function ratingsSyncedAt(db: DB) {
	const row = db.select().from(appSettings).where(eq(appSettings.key, SYNCED_KEY)).get();
	return row ? Number(row.value) || 0 : 0;
}

/** The ratings of these IMDb titles. */
export function ratingsOf(db: DB, tconsts: string[]) {
	const ids = [...new Set(tconsts)];
	const result = new Map<string, number>();
	for (let i = 0; i < ids.length; i += 500) {
		for (const row of db
			.select()
			.from(imdbRatings)
			.where(inArray(imdbRatings.tconst, ids.slice(i, i + 500)))
			.all()) {
			result.set(row.tconst, row.rating);
		}
	}
	return result;
}

/** What TMDB told about IPTV items (IMDb title, release date), by item id. */
export function iptvMatches(db: DB, itemIds: string[]) {
	const ids = [...new Set(itemIds.filter((id) => id.startsWith('iptv-')))];
	const result = new Map<string, { imdbId: string | null; releaseDate: string | null }>();
	for (let i = 0; i < ids.length; i += 500) {
		for (const row of db
			.select()
			.from(iptvImdb)
			.where(inArray(iptvImdb.itemId, ids.slice(i, i + 500)))
			.all()) {
			if (row.imdbId || row.releaseDate) result.set(row.itemId, row);
		}
	}
	return result;
}

/** Goes up when ratings or IPTV matches change, so lists sorted by rating know to re-sort. */
let ratingsVersion = 0;

export function imdbVersion() {
	return ratingsVersion;
}

export function imdbChanged() {
	ratingsVersion++;
}

/** The database ratings are read from: set when the app starts (unit tests leave it unset). */
let source: (() => DB) | null = null;

export function useImdbRatings(db: () => DB) {
	source = db;
}

/**
 * Items with their IMDb rating first among their ratings (Plex items by the IMDb id Plex gives,
 * IPTV items by the one found through TMDB). IPTV items also get their release date from TMDB
 * (and their year, when the provider gives none). Items without either are left as they are.
 */
export function withImdbRatings<T extends MediaItem>(items: T[], db = source?.()): T[] {
	if (!db || !items.length) return items;
	const iptv = iptvMatches(
		db,
		items.map((i) => i.id)
	);
	const imdbOf = (item: T) => item.imdbId ?? iptv.get(item.id)?.imdbId ?? undefined;
	const ratings = ratingsOf(
		db,
		items.map(imdbOf).filter((id): id is string => !!id)
	);
	return items.map((item) => {
		const match = iptv.get(item.id);
		const released = match?.releaseDate;
		const dated: T = released
			? {
					...item,
					releaseDate: released,
					year: item.year ?? Number(released.slice(0, 4))
				}
			: item;
		const id = imdbOf(item);
		const value = id ? ratings.get(id) : undefined;
		if (value === undefined) return dated;
		// IMDb's replaces an IPTV provider's own rating.
		const others = item.ratings.filter((r) => r.source !== 'IMDb' && r.source !== 'IPTV');
		return {
			...dated,
			imdbId: id,
			ratings: [{ source: 'IMDb', type: 'audience', value }, ...others]
		};
	});
}

/** The IMDb rating of an item, once `withImdbRatings` added it. */
export function imdbRating(item: MediaItem) {
	return item.ratings.find((r) => r.source === 'IMDb')?.value;
}
