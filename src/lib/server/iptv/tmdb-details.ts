import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { MediaItem, Person } from '#lib/plex-types.js';
import type { DB } from '../db';
import { iptvImdb } from '../db/schema';
import { tmdbClient, tmdbKey } from '../imdb/tmdb';
import { imageUrl } from '../plex/images';
import { cached } from './cache';

/** TMDB's details of a title are kept this long. */
const MAX_AGE = 30 * 24 * 3600_000;
/** A details page waits this long for TMDB the first time; the answer is kept for next time. */
const WAIT = 4_000;

const PROFILE = 'https://image.tmdb.org/t/p/w185';

const person = z.looseObject({
	name: z.string(),
	character: z.string().nullish(),
	job: z.string().nullish(),
	profile_path: z.string().nullish()
});
const detailsSchema = z.looseObject({
	tagline: z.string().nullish(),
	release_date: z.string().nullish(),
	first_air_date: z.string().nullish(),
	production_companies: z.array(z.looseObject({ name: z.string() })).nullish(),
	networks: z.array(z.looseObject({ name: z.string() })).nullish(),
	created_by: z.array(person).nullish(),
	credits: z
		.looseObject({ cast: z.array(person).nullish(), crew: z.array(person).nullish() })
		.nullish()
});

const DATE = /^\d{4}-\d\d-\d\d$/;

const face = (path?: string | null) =>
	path && /^\/[\w.-]+$/.test(path) ? imageUrl(`${PROFILE}${path}`, 'square', 200) : undefined;

const names = (people: z.infer<typeof person>[]): Person[] => {
	const seen = new Set<string>();
	return people
		.filter((p) => !seen.has(p.name) && seen.add(p.name))
		.map((p) => ({ id: null, name: p.name, thumb: face(p.profile_path) }));
};

/** What TMDB adds to an IPTV movie or show: cast with photos, crew, studio, tagline, date. */
export function fromTmdb(value: unknown): Partial<MediaItem> | null {
	const parsed = detailsSchema.safeParse(value);
	if (!parsed.success) return null;
	const d = parsed.data;
	const crew = d.credits?.crew ?? [];
	const released = d.release_date ?? d.first_air_date;
	const directors = names(crew.filter((p) => p.job === 'Director'));
	return {
		tagline: d.tagline || undefined,
		releaseDate: released && DATE.test(released) ? released : undefined,
		studio: d.production_companies?.[0]?.name ?? d.networks?.[0]?.name,
		cast: (d.credits?.cast ?? []).slice(0, 20).map((p) => ({
			id: null,
			name: p.name,
			role: p.character || undefined,
			thumb: face(p.profile_path)
		})),
		directors: directors.length ? directors : names(d.created_by ?? []),
		writers: names(crew.filter((p) => p.job === 'Screenplay' || p.job === 'Writer')).slice(0, 5)
	};
}

/**
 * An IPTV movie or show with what TMDB knows of it (needs a TMDB key, and the title matched to
 * TMDB or the provider's TMDB id). TMDB's cast replaces the provider's names: it has photos and
 * roles. Without an answer within a few seconds the item is shown as it is.
 */
export async function withTmdbDetails(
	db: DB,
	item: MediaItem,
	kind: 'movie' | 'tv',
	providerTmdbId?: number
): Promise<MediaItem> {
	const key = tmdbKey(db);
	if (!key) return item;
	const row = db.select().from(iptvImdb).where(eq(iptvImdb.itemId, item.id)).get();
	const tmdbId = row?.tmdbId ?? providerTmdbId;
	if (!tmdbId) return item;
	const get = tmdbClient(key, 0);
	const entry = cached(
		db,
		`tmdb:${kind}:${tmdbId}`,
		() => get(`/${kind}/${tmdbId}`, { append_to_response: 'credits' }),
		{ maxAge: MAX_AGE, usable: (v) => detailsSchema.safeParse(v).success }
	).catch(() => null);
	const answer = await Promise.race([
		entry,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), WAIT).unref())
	]);
	const extra = answer && fromTmdb(answer.value);
	if (!extra) return item;
	return {
		...item,
		tagline: item.tagline ?? extra.tagline,
		releaseDate: extra.releaseDate ?? item.releaseDate,
		year: item.year ?? (extra.releaseDate ? Number(extra.releaseDate.slice(0, 4)) : undefined),
		studio: item.studio ?? extra.studio,
		cast: extra.cast?.length ? extra.cast : item.cast,
		directors: extra.directors?.length ? extra.directors : item.directors,
		writers: extra.writers?.length ? extra.writers : item.writers
	};
}
