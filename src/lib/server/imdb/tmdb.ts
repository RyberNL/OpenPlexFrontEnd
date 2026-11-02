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
const imdbIdSchema = z.looseObject({ imdb_id: z.string().nullish() });

const IMDB_ID = /^tt\d{5,10}$/;

/**
 * The IMDb title of a movie or show: by its TMDB id when known, else TMDB's best match for its
 * title (and year). Null when TMDB finds none, or has no IMDb id for it.
 */
export async function findImdb(
	get: TmdbGet,
	kind: 'movie' | 'tv',
	title: { name: string; year?: number; tmdbId?: number }
): Promise<{ tmdbId: number; imdbId: string } | null> {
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
	const ids = imdbIdSchema.safeParse(
		await get(kind === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}/external_ids`)
	);
	const imdbId = ids.success ? ids.data.imdb_id : null;
	return imdbId && IMDB_ID.test(imdbId) ? { tmdbId, imdbId } : null;
}
