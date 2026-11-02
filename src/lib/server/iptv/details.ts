import { z } from 'zod';
import type { MediaItem, Person } from '#lib/plex-types.js';
import type { XtreamAccount } from '../catchup/threadfin';
import { api } from '../catchup/xtream';
import type { DB } from '../db';
import { imageUrl, presentItem } from '../plex/images';
import { baseItem, catalogTitle } from './catalog';
import { withImdbRatings } from '../imdb/ratings';
import { inProgress, withEpisodeCounts, withProgress } from './progress';
import { cleanTitle, decodeEntities, providerAccount } from './provider';

const text = z
	.union([z.string(), z.number()])
	.nullish()
	.transform((v) =>
		v === null || v === undefined ? undefined : decodeEntities(String(v)).trim() || undefined
	);
const image = z
	.union([z.string(), z.array(z.string())])
	.nullish()
	.transform((v) => {
		const url = Array.isArray(v) ? v[0] : v;
		return url && /^https?:\/\//.test(url) ? url : undefined;
	});
const seconds = z
	.union([z.string(), z.number()])
	.nullish()
	.transform((v) => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n * 1000 : undefined;
	});

const infoSchema = z.looseObject({
	plot: text,
	description: text,
	genre: text,
	releasedate: text,
	releaseDate: text,
	cast: text,
	director: text,
	movie_image: image,
	cover_big: image,
	cover: image,
	backdrop_path: image,
	duration_secs: seconds
});

const vodInfoSchema = z.object({
	info: z.union([infoSchema, z.array(z.unknown())]).optional(),
	movie_data: z
		.looseObject({
			container_extension: z
				.string()
				.regex(/^\w{1,8}$/)
				.optional()
		})
		.optional()
});

const episodeSchema = z.looseObject({
	id: z.coerce.string().regex(/^\d{1,12}$/),
	episode_num: z.coerce.number().optional(),
	season: z.coerce.number().optional(),
	title: text,
	container_extension: z
		.string()
		.regex(/^\w{1,8}$/)
		.optional(),
	info: z.union([infoSchema, z.array(z.unknown())]).optional()
});

const seriesInfoSchema = z.object({
	info: z.union([infoSchema.extend({ name: text }), z.array(z.unknown())]).optional(),
	seasons: z
		.array(
			z.looseObject({
				season_number: z.coerce.number(),
				name: text,
				cover: image,
				cover_big: image
			})
		)
		.nullish(),
	episodes: z
		.union([z.record(z.string(), z.array(z.unknown())), z.array(z.array(z.unknown()))])
		.nullish()
});

type Info = Partial<z.infer<typeof infoSchema>>;
const infoOf = (info: unknown): Info => (info && !Array.isArray(info) ? (info as Info) : {});

const people = (names?: string): Person[] =>
	(names ?? '')
		.split(/\s*,\s*/)
		.filter(Boolean)
		.slice(0, 20)
		.map((name) => ({ id: null, name }));
const genres = (genre?: string) => (genre ?? '').split(/\s*[,/]\s*/).filter(Boolean);
const yearOf = (date?: string) => {
	const match = date && /\b((?:19|20)\d\d)\b/.exec(date);
	return match ? Number(match[1]) : undefined;
};

/** A movie's full details; its file's extension too (the provider's URL needs it). */
export async function movieDetails(db: DB, account: XtreamAccount, id: string) {
	const title = await catalogTitle(db, id);
	if (!title) return null;
	const raw = vodInfoSchema.safeParse(
		await api(account, { action: 'get_vod_info', vod_id: id.slice('iptv-m'.length) })
	);
	const info = infoOf(raw.success ? raw.data.info : undefined);
	const release = info.releasedate ?? info.releaseDate;
	// The listed item's images are relay URLs already; only the backdrop is new.
	const item: MediaItem = {
		...title.item,
		summary: info.plot ?? info.description,
		genres: genres(info.genre),
		releaseDate: release,
		year: title.item.year ?? yearOf(release),
		duration: info.duration_secs,
		directors: people(info.director),
		cast: people(info.cast),
		art: imageUrl(info.backdrop_path, 'art', 1280)
	};
	return {
		item,
		extension:
			(raw.success ? raw.data.movie_data?.container_extension : undefined) ?? title.extension
	};
}

/** A series with its seasons and episodes, as the provider lists them. */
export type SeriesDetails = {
	show: MediaItem;
	seasons: MediaItem[];
	episodes: (MediaItem & { extension?: string })[];
};

const SERIES_TTL = 3600_000;
const seriesCache = new Map<string, { at: number; details: Promise<SeriesDetails | null> }>();

export function clearSeriesCache() {
	seriesCache.clear();
}

/** A series' details, seasons and episodes (cached for an hour). */
export function seriesDetails(db: DB, account: XtreamAccount, seriesId: string) {
	const hit = seriesCache.get(seriesId);
	if (hit && Date.now() - hit.at < SERIES_TTL) return hit.details;
	const details = loadSeries(db, account, seriesId);
	seriesCache.set(seriesId, { at: Date.now(), details });
	details.catch(() => seriesCache.delete(seriesId));
	if (seriesCache.size > 200) seriesCache.delete(seriesCache.keys().next().value!);
	return details;
}

async function loadSeries(
	db: DB,
	account: XtreamAccount,
	seriesId: string
): Promise<SeriesDetails | null> {
	const listed = await catalogTitle(db, `iptv-s${seriesId}`);
	if (!listed) return null;
	const raw = seriesInfoSchema.safeParse(
		await api(account, { action: 'get_series_info', series_id: seriesId })
	);
	const data = raw.success ? raw.data : {};
	const info = infoOf(data.info);
	const showId = listed.item.id;
	const show: MediaItem = {
		...listed.item,
		summary: info.plot ?? listed.item.summary,
		genres: info.genre ? genres(info.genre) : listed.item.genres,
		directors: people(info.director),
		cast: people(info.cast)
	};

	const episodeLists = Array.isArray(data.episodes)
		? data.episodes
		: Object.values(data.episodes ?? {});
	const episodes = episodeLists
		.flat()
		.map((e) => episodeSchema.safeParse(e))
		.flatMap((r) => (r.success ? [r.data] : []))
		.map((e) => {
			const einfo = infoOf(e.info);
			const season = e.season ?? 1;
			return {
				...presentItem(
					baseItem({
						id: `iptv-e${seriesId}-${e.id}`,
						type: 'episode',
						title: e.title ? cleanTitle(e.title).title : `Episode ${e.episode_num ?? ''}`.trim(),
						index: e.episode_num,
						parentIndex: season,
						parentId: `iptv-s${seriesId}-${season}`,
						parentTitle: `Season ${season}`,
						grandparentId: showId,
						grandparentTitle: show.title,
						summary: einfo.plot,
						thumb: einfo.movie_image,
						duration: einfo.duration_secs,
						releaseDate: einfo.releasedate ?? einfo.releaseDate,
						librarySectionId: 'iptv-series'
					})
				),
				poster: show.thumb,
				extension: e.container_extension
			};
		})
		.sort((a, b) => (a.parentIndex ?? 0) - (b.parentIndex ?? 0) || (a.index ?? 0) - (b.index ?? 0));

	const seasonInfo = new Map((data.seasons ?? []).map((s) => [s.season_number, s]));
	const seasonNumbers = [...new Set(episodes.map((e) => e.parentIndex ?? 1))].sort((a, b) => a - b);
	const seasons = seasonNumbers.map((n) => {
		const s = seasonInfo.get(n);
		const count = episodes.filter((e) => e.parentIndex === n).length;
		const season = presentItem(
			baseItem({
				id: `iptv-s${seriesId}-${n}`,
				type: 'season',
				title: s?.name && !/^season\s*\d+$/i.test(s.name) ? s.name : `Season ${n}`,
				index: n,
				parentId: showId,
				parentTitle: show.title,
				thumb: s?.cover_big ?? s?.cover,
				leafCount: count,
				librarySectionId: 'iptv-series'
			})
		);
		return { ...season, thumb: season.thumb ?? show.thumb };
	});
	return {
		show: { ...show, childCount: seasons.length, leafCount: episodes.length },
		seasons,
		episodes
	};
}

/** An episode as the browser gets it (without the server's file details). */
function plain(episode: SeriesDetails['episodes'][number]): MediaItem {
	const item: MediaItem & { extension?: string } = { ...episode };
	delete item.extension;
	return item;
}

/** Splits an IPTV item id: movie `iptv-m<id>`, show `iptv-s<id>`, season `iptv-s<id>-<n>`, episode `iptv-e<series>-<id>`. */
export function parseIptvId(id: string) {
	let m = /^iptv-m(\d{1,12})$/.exec(id);
	if (m) return { kind: 'movie' as const, streamId: m[1] };
	m = /^iptv-s(\d{1,12})$/.exec(id);
	if (m) return { kind: 'show' as const, seriesId: m[1] };
	m = /^iptv-s(\d{1,12})-(\d{1,4})$/.exec(id);
	if (m) return { kind: 'season' as const, seriesId: m[1], season: Number(m[2]) };
	m = /^iptv-e(\d{1,12})-(\d{1,12})$/.exec(id);
	if (m) return { kind: 'episode' as const, seriesId: m[1], episodeId: m[2] };
	return null;
}

/** Details of any IPTV item; null when it isn't in the chosen categories (any more). */
export async function iptvItemDetails(db: DB, id: string): Promise<MediaItem | null> {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || !parsed) return null;
	if (parsed.kind === 'movie') return (await movieDetails(db, account, id))?.item ?? null;
	const series = await seriesDetails(db, account, parsed.seriesId);
	if (!series) return null;
	if (parsed.kind === 'show') return series.show;
	if (parsed.kind === 'season') return series.seasons.find((s) => s.id === id) ?? null;
	const episode = series.episodes.find((e) => e.id === id);
	if (!episode) return null;
	return plain(episode);
}

/** A show's seasons, or a season's episodes. */
export async function iptvChildren(db: DB, id: string): Promise<MediaItem[]> {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || !parsed || (parsed.kind !== 'show' && parsed.kind !== 'season')) return [];
	const series = await seriesDetails(db, account, parsed.seriesId);
	if (!series) return [];
	if (parsed.kind === 'show') return series.seasons;
	return series.episodes.filter((e) => e.parentIndex === parsed.season).map(plain);
}

/** The episode after this one in the series (across seasons), if any. */
export async function iptvNextEpisode(db: DB, id: string) {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || parsed?.kind !== 'episode') return null;
	const series = await seriesDetails(db, account, parsed.seriesId);
	const index = series?.episodes.findIndex((e) => e.id === id) ?? -1;
	const next = index >= 0 ? series!.episodes[index + 1] : undefined;
	if (!next) return null;
	return plain(next);
}

/**
 * What the item page shows for an IPTV title, with the user's progress: a movie or episode; a
 * show with its seasons (episode counts watched) and the episode to watch next; or a season with
 * its episodes.
 */
export async function iptvItemPage(db: DB, userId: string, id: string) {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || !parsed) return null;
	if (parsed.kind === 'movie') {
		const item = await iptvItemDetails(db, id);
		return (
			item && {
				item: withImdbRatings(withProgress(db, userId, [item]))[0],
				seasons: [],
				episodes: [],
				next: null
			}
		);
	}
	const series = await seriesDetails(db, account, parsed.seriesId);
	if (!series) return null;
	const episodes = withProgress(db, userId, series.episodes.map(plain));
	const ofSeason = (n?: number) => episodes.filter((e) => e.parentIndex === n);
	if (parsed.kind === 'episode') {
		const item = episodes.find((e) => e.id === id);
		return item && { item, seasons: [], episodes: [], next: null };
	}
	if (parsed.kind === 'season') {
		const season = series.seasons.find((s) => s.id === id);
		if (!season) return null;
		return {
			item: withEpisodeCounts(db, userId, season, ofSeason(season.index)),
			seasons: [],
			episodes: ofSeason(season.index),
			next: null
		};
	}
	// Next: the episode being watched, else the first not yet watched after the last watched one.
	const lastWatched = episodes.findLastIndex((e) => e.watched);
	const next =
		episodes.find((e) => e.viewOffset) ??
		episodes.slice(lastWatched + 1).find((e) => !e.watched) ??
		null;
	return {
		item: withImdbRatings([withEpisodeCounts(db, userId, series.show, episodes)])[0],
		seasons: series.seasons.map((s) => withEpisodeCounts(db, userId, s, ofSeason(s.index))),
		episodes: [],
		next
	};
}

/** The playable titles an item stands for: itself, or a season's or show's episodes. */
export async function iptvTitlesOf(db: DB, id: string): Promise<string[]> {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || !parsed) return [];
	if (parsed.kind === 'movie' || parsed.kind === 'episode') return [id];
	const series = await seriesDetails(db, account, parsed.seriesId);
	return (series?.episodes ?? [])
		.filter((e) => parsed.kind === 'show' || e.parentIndex === parsed.season)
		.map((e) => e.id);
}

/** The IPTV titles the user is in the middle of (still offered), most recent first. */
export async function iptvContinueWatching(db: DB, userId: string, limit = 10) {
	const account = providerAccount();
	if (!account) return [];
	const items = await Promise.all(
		inProgress(db, userId, limit).map(async (row) => {
			const parsed = parseIptvId(row.itemId);
			if (parsed?.kind === 'movie') return (await catalogTitle(db, row.itemId))?.item ?? null;
			if (parsed?.kind !== 'episode') return null;
			const series = await seriesDetails(db, account, parsed.seriesId).catch(() => null);
			const episode = series?.episodes.find((e) => e.id === row.itemId);
			return episode ? plain(episode) : null;
		})
	);
	return withImdbRatings(
		withProgress(
			db,
			userId,
			items.filter((i): i is MediaItem => i !== null)
		)
	);
}
