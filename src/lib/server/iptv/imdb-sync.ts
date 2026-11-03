import { count, isNotNull } from 'drizzle-orm';
import type { DB } from '../db';
import { iptvImdb } from '../db/schema';
import { imdbChanged, RATINGS_MAX_AGE, ratingsSyncedAt, syncImdbRatings } from '../imdb/ratings';
import { findImdb, TmdbAuthError, tmdbClient, tmdbKey, type TmdbGet } from '../imdb/tmdb';
import { catalogTitles } from './catalog';
import { providerAccount } from './provider';

/** A title TMDB had no match for is looked up again after this long (new releases get added). */
const RETRY_UNMATCHED = 7 * 24 * 3600_000;
/** Matches are checked again after this long. */
const RECHECK_MATCHED = 90 * 24 * 3600_000;

/**
 * Finds the IMDb title of every offered IPTV movie and show that has none yet, through TMDB.
 * Returns how many were looked up and matched.
 */
export async function matchIptvTitles(db: DB, get: TmdbGet, now = Date.now()) {
	const known = new Map(
		db
			.select()
			.from(iptvImdb)
			.all()
			.map((row) => [row.itemId, row])
	);
	const due = (id: string) => {
		const row = known.get(id);
		if (!row) return true;
		// Matched before release dates were kept: asked for by its TMDB id (one request).
		if (row.tmdbId && row.datedAt === null) return true;
		return now - row.checkedAt > (row.imdbId ? RECHECK_MATCHED : RETRY_UNMATCHED);
	};
	const [movies, series] = await Promise.all([
		catalogTitles(db, 'movie'),
		catalogTitles(db, 'series')
	]);
	let looked = 0;
	let matched = 0;
	for (const [kind, titles] of [
		['movie', movies],
		['tv', series]
	] as const) {
		for (const { item } of titles) {
			if (!due(item.id)) continue;
			let found: Awaited<ReturnType<typeof findImdb>>;
			try {
				const row = known.get(item.id);
				const tmdbId = row?.datedAt === null ? (row.tmdbId ?? undefined) : undefined;
				found = await findImdb(get, kind, { name: item.title, year: item.year, tmdbId });
			} catch (error) {
				if (error instanceof TmdbAuthError) throw error;
				// A failed lookup is retried on the next run.
				continue;
			}
			looked++;
			if (found?.imdbId) matched++;
			const values = {
				itemId: item.id,
				imdbId: found?.imdbId ?? null,
				tmdbId: found?.tmdbId ?? null,
				checkedAt: Date.now(),
				releaseDate: found?.releaseDate ?? null,
				datedAt: Date.now()
			};
			db.insert(iptvImdb)
				.values(values)
				.onConflictDoUpdate({ target: iptvImdb.itemId, set: values })
				.run();
			if (found) imdbChanged();
		}
	}
	return { looked, matched };
}

/** How many IPTV titles have an IMDb title, of how many looked up. */
export function matchStatus(db: DB) {
	const total = db.select({ n: count() }).from(iptvImdb).get()?.n ?? 0;
	const matched =
		db.select({ n: count() }).from(iptvImdb).where(isNotNull(iptvImdb.imdbId)).get()?.n ?? 0;
	return { total, matched };
}

let running: Promise<void> | null = null;
let lastError: string | null = null;

/** The last thing that went wrong in the IMDb jobs, for the admin page. */
export function imdbJobError() {
	return lastError;
}

/**
 * The IMDb jobs: IMDb's ratings file once a day, then IPTV titles matched through TMDB (with a
 * key). One run at a time; a run asked for while one is busy is skipped.
 */
export function runImdbJobs(db: DB): Promise<void> {
	if (running) return running;
	const run = (async () => {
		try {
			lastError = null;
			if (Date.now() - ratingsSyncedAt(db) > RATINGS_MAX_AGE * 0.9) {
				const rows = await syncImdbRatings(db, process.env.IMDB_RATINGS_URL || undefined);
				console.log(`IMDb ratings updated: ${rows} titles`);
			}
			const key = tmdbKey(db);
			if (key && providerAccount()) {
				const { looked, matched } = await matchIptvTitles(db, tmdbClient(key));
				if (looked) console.log(`IPTV titles matched to IMDb: ${matched} of ${looked}`);
			}
		} catch (error) {
			lastError = error instanceof TmdbAuthError ? error.message : (error as Error).message;
			console.warn('IMDb jobs failed:', lastError);
		}
	})();
	// Cleared once this run ends, however soon (a run with nothing to do ends at once).
	running = run;
	void run.finally(() => {
		if (running === run) running = null;
	});
	return run;
}

/** Runs the IMDb jobs soon after start and every few hours. */
export function scheduleImdbJobs(db: () => DB) {
	const delay = Number(process.env.IMDB_JOBS_DELAY_MS) || 30_000;
	setTimeout(() => void runImdbJobs(db()), delay).unref();
	setInterval(() => void runImdbJobs(db()), 6 * 3600_000).unref();
}
