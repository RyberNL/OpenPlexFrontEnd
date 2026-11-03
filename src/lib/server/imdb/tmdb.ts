import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { decrypt, encrypt } from '../crypto';
import { contexts } from '../crypto-contexts';
import type { DB } from '../db';
import { appSettings } from '../db/schema';

/** App setting holding the TMDB API key, encrypted (see contexts.tmdbKey). */
export const TMDB_KEY_SETTING = 'tmdb.keyEnc';

/** TMDB's API (overridable for tests). */
export function tmdbBase() {
	return (process.env.TMDB_API_URL ?? 'https://api.themoviedb.org/3').replace(/\/+$/, '');
}

export function tmdbKey(db: DB): string | null {
	const row = db.select().from(appSettings).where(eq(appSettings.key, TMDB_KEY_SETTING)).get();
	if (!row) return null;
	try {
		return decrypt(row.value, contexts.tmdbKey());
	} catch {
		return null;
	}
}

/** Saves the TMDB key (encrypted), or removes it. */
export function saveTmdbKey(db: DB, key: string | null) {
	if (!key) {
		db.delete(appSettings).where(eq(appSettings.key, TMDB_KEY_SETTING)).run();
		return;
	}
	const value = encrypt(key, contexts.tmdbKey());
	db.insert(appSettings)
		.values({ key: TMDB_KEY_SETTING, value })
		.onConflictDoUpdate({ target: appSettings.key, set: { value } })
		.run();
}

export class TmdbAuthError extends Error {
	constructor() {
		super('TMDB refused the API key');
		this.name = 'TmdbAuthError';
	}
}

/**
 * A TMDB client: a v4 read access token (a long JWT) as bearer token, or a v3 API key as query
 * parameter. Paced to stay well within TMDB's rate limit; waits when TMDB asks it to.
 */
export function tmdbClient(key: string, pause = 120) {
	const bearer = key.includes('.') && key.length > 60;
	let last = 0;
	return async function get(
		path: string,
		params: Record<string, string | number | undefined> = {}
	) {
		const wait = last + pause - Date.now();
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		last = Date.now();
		const query = new URLSearchParams();
		for (const [k, v] of Object.entries(params))
			if (v !== undefined && v !== '') query.set(k, String(v));
		if (!bearer) query.set('api_key', key);
		for (let attempt = 0; ; attempt++) {
			const response = await fetch(`${tmdbBase()}${path}?${query}`, {
				headers: bearer
					? { authorization: `Bearer ${key}`, accept: 'application/json' }
					: { accept: 'application/json' },
				signal: AbortSignal.timeout(15_000)
			});
			if (response.status === 401) throw new TmdbAuthError();
			if (response.status === 429 && attempt < 3) {
				const after = Number(response.headers.get('retry-after')) || 2;
				await new Promise((resolve) => setTimeout(resolve, after * 1000));
				continue;
			}
			if (response.status === 404) return null;
			if (!response.ok) throw new Error(`TMDB answered ${response.status}`);
			return (await response.json()) as unknown;
		}
	};
}
export type TmdbGet = ReturnType<typeof tmdbClient>;

const searchSchema = z.object({
	results: z.array(z.looseObject({ id: z.number(), popularity: z.number().optional() })).default([])
});
const detailsSchema = z.looseObject({
	imdb_id: z.string().nullish(),
	release_date: z.string().nullish(),
	first_air_date: z.string().nullish(),
	external_ids: z.looseObject({ imdb_id: z.string().nullish() }).nullish()
});

const IMDB_ID = /^tt\d{5,10}$/;
const DATE = /^\d{4}-\d\d-\d\d$/;

export type TmdbMatch = { tmdbId: number; imdbId: string | null; releaseDate: string | null };

/**
 * The IMDb title and release date of a movie or show: by its TMDB id when known, else TMDB's best
 * match for its title (and year). Null when TMDB finds none.
 */
export async function findImdb(
	get: TmdbGet,
	kind: 'movie' | 'tv',
	title: { name: string; year?: number; tmdbId?: number }
): Promise<TmdbMatch | null> {
	let tmdbId = title.tmdbId;
	if (!tmdbId) {
		const yearParam = kind === 'movie' ? 'year' : 'first_air_date_year';
		const search = async (year?: number) =>
			searchSchema.safeParse(
				await get(`/search/${kind}`, {
					query: title.name,
					[yearParam]: year,
					include_adult: 'false'
				})
			);
		let found = await search(title.year);
		// Providers' years are sometimes off by one: try without.
		if (title.year && found.success && !found.data.results.length) found = await search();
		tmdbId = found.success ? found.data.results[0]?.id : undefined;
		if (!tmdbId) return null;
	}
	const details = detailsSchema.safeParse(
		await get(`/${kind}/${tmdbId}`, kind === 'tv' ? { append_to_response: 'external_ids' } : {})
	);
	if (!details.success) return null;
	const imdbId = details.data.imdb_id ?? details.data.external_ids?.imdb_id;
	const date = kind === 'movie' ? details.data.release_date : details.data.first_air_date;
	return {
		tmdbId,
		imdbId: imdbId && IMDB_ID.test(imdbId) ? imdbId : null,
		releaseDate: date && DATE.test(date) ? date : null
	};
}
