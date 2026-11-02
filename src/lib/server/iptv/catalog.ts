import { z } from 'zod';
import type { Library, MediaItem, Page } from '#lib/plex-types.js';
import type { XtreamAccount } from '../catchup/threadfin';
import { api } from '../catchup/xtream';
import type { DB } from '../db';
import { presentItem } from '../plex/images';
import { LIBRARY_SORTS, type LibraryFilters, type LibrarySort, type SortDir } from '../plex/api';
import { withImdbRatings } from '../imdb/ratings';
import { watchedIds, withProgress } from './progress';
import {
	cleanTitle,
	decodeEntities,
	providerAccount,
	providerCategories,
	selectedCategories,
	type Category,
	type VodKind
} from './provider';

/** The two app libraries the provider's catalogues appear as. */
export const IPTV_LIBRARIES = {
	'iptv-movies': { kind: 'movie', type: 'movie', title: 'IPTV Films' },
	'iptv-series': { kind: 'series', type: 'show', title: 'IPTV Series' }
} as const satisfies Record<string, { kind: VodKind; type: Library['type']; title: string }>;
export type IptvLibraryId = keyof typeof IPTV_LIBRARIES;

export function isIptvLibrary(id: string): id is IptvLibraryId {
	return id in IPTV_LIBRARIES;
}

/** Whether an item id is one of the provider's (`iptv-m…`, `iptv-s…`, `iptv-e…`). */
export function isIptvId(id: string) {
	return id.startsWith('iptv-');
}

/** The IPTV libraries with categories chosen, for the navigation. */
export function iptvLibraries(db: DB): Library[] {
	if (!providerAccount()) return [];
	const selection = selectedCategories(db);
	return Object.entries(IPTV_LIBRARIES)
		.filter(([, lib]) => selection[lib.kind].length > 0)
		.map(([id, lib]) => ({ id, type: lib.type, title: lib.title }));
}

/** A title of the catalogue, with what the server needs to play it. */
export type CatalogTitle = {
	item: MediaItem;
	/** The chosen categories the provider lists it in. */
	categories: string[];
	/** Movies: the file's extension in the provider's URL. */
	extension?: string;
};

const rating = z
	.union([z.string(), z.number()])
	.nullish()
	.transform((v) => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n : undefined;
	});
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

const movieSchema = z.looseObject({
	stream_id: z.coerce.string().regex(/^\d{1,12}$/),
	name: z.coerce.string(),
	stream_icon: image,
	rating,
	added: z.coerce.number().optional(),
	container_extension: z
		.string()
		.regex(/^\w{1,8}$/)
		.optional()
});

const seriesSchema = z.looseObject({
	series_id: z.coerce.string().regex(/^\d{1,12}$/),
	name: z.coerce.string(),
	cover: image,
	backdrop_path: image,
	plot: text,
	genre: text,
	releaseDate: text,
	rating,
	last_modified: z.coerce.number().optional()
});

/** A blank item with the fields every MediaItem has. */
export function baseItem(
	fields: Pick<MediaItem, 'id' | 'type' | 'title'> & Partial<MediaItem>
): MediaItem {
	return {
		watched: false,
		viewCount: 0,
		ratings: [],
		genres: [],
		directors: [],
		writers: [],
		cast: [],
		versions: [],
		markers: [],
		chapters: [],
		extras: [],
		...fields
	};
}

const yearOf = (date?: string) => {
	const match = date && /\b((?:19|20)\d\d)\b/.exec(date);
	return match ? Number(match[1]) : undefined;
};

export function toMovie(raw: unknown, category: string): CatalogTitle | null {
	const parsed = movieSchema.safeParse(raw);
	if (!parsed.success) return null;
	const m = parsed.data;
	const { title, year } = cleanTitle(m.name);
	return {
		categories: [category],
		extension: m.container_extension,
		item: presentItem(
			baseItem({
				id: `iptv-m${m.stream_id}`,
				type: 'movie',
				title,
				year,
				thumb: m.stream_icon,
				addedAt: m.added ? m.added * 1000 : undefined,
				ratings: m.rating ? [{ source: 'IPTV', type: 'audience', value: m.rating }] : [],
				librarySectionId: 'iptv-movies'
			})
		)
	};
}

export function toShow(raw: unknown, category: string): CatalogTitle | null {
	const parsed = seriesSchema.safeParse(raw);
	if (!parsed.success) return null;
	const s = parsed.data;
	const { title, year } = cleanTitle(s.name);
	return {
		categories: [category],
		item: presentItem(
			baseItem({
				id: `iptv-s${s.series_id}`,
				type: 'show',
				title,
				year: year ?? yearOf(s.releaseDate),
				summary: s.plot,
				thumb: s.cover,
				art: s.backdrop_path,
				genres: s.genre ? s.genre.split(/\s*[,/]\s*/).filter(Boolean) : [],
				releaseDate: s.releaseDate,
				addedAt: s.last_modified ? s.last_modified * 1000 : undefined,
				ratings: s.rating ? [{ source: 'IPTV', type: 'audience', value: s.rating }] : [],
				librarySectionId: 'iptv-series'
			})
		)
	};
}

/** Catalogue listings change daily at most; one is reused for this long. */
const CACHE_TTL = 6 * 3600_000;
const cache = new Map<string, { at: number; titles: Promise<CatalogTitle[]> }>();

export function clearIptvCache() {
	cache.clear();
}

async function fetchCategory(account: XtreamAccount, kind: VodKind, category: string) {
	const action = kind === 'movie' ? 'get_vod_streams' : 'get_series';
	const list = await api(account, { action, category_id: category }, 120_000);
	if (!Array.isArray(list)) return [];
	const convert = kind === 'movie' ? toMovie : toShow;
	return list.map((raw) => convert(raw, category)).filter((t): t is CatalogTitle => t !== null);
}

/** One category's titles: cached, and on a failed refresh the previous listing stays. */
function categoryTitles(account: XtreamAccount, kind: VodKind, category: string) {
	const key = `${account.base}|${kind}|${category}`;
	const hit = cache.get(key);
	const now = Date.now();
	if (hit && now - hit.at < CACHE_TTL) return hit.titles;
	const titles = fetchCategory(account, kind, category).catch((error) => {
		if (hit) return hit.titles;
		cache.delete(key);
		throw error;
	});
	cache.set(key, { at: now, titles });
	return titles;
}

/** Every title of the chosen categories of a catalogue (a title in two categories once). */
export async function catalogTitles(db: DB, kind: VodKind): Promise<CatalogTitle[]> {
	const account = providerAccount();
	if (!account) return [];
	const lists = await Promise.all(
		selectedCategories(db)[kind].map((category) =>
			categoryTitles(account, kind, category).catch((error) => {
				console.warn(`IPTV ${kind} category ${category} could not be loaded:`, error.message);
				return [];
			})
		)
	);
	// A title listed in several categories once, in all of them.
	const byId = new Map<string, CatalogTitle>();
	for (const title of lists.flat()) {
		const seen = byId.get(title.item.id);
		if (seen) seen.categories = [...new Set([...seen.categories, ...title.categories])];
		else byId.set(title.item.id, { ...title, categories: [...title.categories] });
	}
	return [...byId.values()];
}

/** One title of the chosen categories, by item id. */
export async function catalogTitle(db: DB, id: string) {
	const kind = id.startsWith('iptv-m') ? 'movie' : id.startsWith('iptv-s') ? 'series' : null;
	if (!kind) return null;
	return (await catalogTitles(db, kind)).find((t) => t.item.id === id) ?? null;
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** "#" for titles not starting with a letter (they sort first), else the letter. */
function letterOf(title: string) {
	const first = title.normalize('NFD')[0]?.toUpperCase() ?? '#';
	return /[A-Z]/.test(first) ? first : '#';
}

function byTitle(a: MediaItem, b: MediaItem) {
	const la = letterOf(a.title);
	const lb = letterOf(b.title);
	if (la !== lb) return la === '#' ? -1 : lb === '#' ? 1 : la.localeCompare(lb);
	return collator.compare(a.title, b.title);
}

/** A sort's value for a title; titles without one go last, whichever the direction. */
const SORT_KEYS: Partial<Record<LibrarySort, (item: MediaItem) => number | undefined>> = {
	added: (item) => item.addedAt,
	released: (item) => item.year,
	rating: (item) => item.ratings.find((r) => r.source === 'IPTV')?.value,
	imdb: (item) => item.ratings.find((r) => r.source === 'IMDb')?.value
};

function comparator(sort: LibrarySort, dir: SortDir) {
	const key = SORT_KEYS[sort];
	if (!key) return dir === 'asc' ? byTitle : (a: MediaItem, b: MediaItem) => byTitle(b, a);
	return (a: MediaItem, b: MediaItem) => {
		const ka = key(a);
		const kb = key(b);
		if (ka === undefined || kb === undefined) {
			return ka === kb ? byTitle(a, b) : ka === undefined ? 1 : -1;
		}
		return (dir === 'asc' ? ka - kb : kb - ka) || byTitle(a, b);
	};
}

/**
 * The library's titles, filtered (category as "genre", year, unwatched for this user) and sorted.
 */
export async function iptvItems(
	db: DB,
	userId: string,
	id: IptvLibraryId,
	sort: LibrarySort,
	filters: LibraryFilters,
	dir: SortDir = LIBRARY_SORTS[sort].dir
): Promise<MediaItem[]> {
	const titles = await catalogTitles(db, IPTV_LIBRARIES[id].kind);
	const watched = filters.unwatched ? watchedIds(db, userId) : null;
	const items = titles
		.filter((t) => !filters.genre || t.categories.includes(filters.genre))
		.map((t) => t.item)
		.filter((item) => !filters.year || String(item.year) === filters.year)
		.filter((item) => !watched?.has(item.id));
	// Sorting by IMDb rating needs every title's; otherwise only the page shown gets them.
	return (sort === 'imdb' ? withImdbRatings(items) : items).sort(comparator(sort, dir));
}

export async function iptvLibraryPage(
	db: DB,
	userId: string,
	id: IptvLibraryId,
	options: {
		sort: LibrarySort;
		dir?: SortDir;
		filters: LibraryFilters;
		offset: number;
		size: number;
	}
): Promise<Page<MediaItem>> {
	const items = await iptvItems(db, userId, id, options.sort, options.filters, options.dir);
	const page = items.slice(options.offset, options.offset + Math.min(options.size, 200));
	return {
		items: withProgress(db, userId, options.sort === 'imdb' ? page : withImdbRatings(page)),
		offset: options.offset,
		total: items.length
	};
}

/** Filter choices: the chosen categories (as genres) and the years titles name. */
export async function iptvLibraryOptions(db: DB, id: IptvLibraryId) {
	const kind = IPTV_LIBRARIES[id].kind;
	const account = providerAccount();
	const chosen = new Set(selectedCategories(db)[kind]);
	const [categories, titles] = await Promise.all([
		account ? providerCategories(account, kind).catch((): Category[] => []) : [],
		catalogTitles(db, kind)
	]);
	const years = [...new Set(titles.map((t) => t.item.year).filter((y) => y !== undefined))].sort(
		(a, b) => b - a
	);
	return {
		genres: categories.filter((c) => chosen.has(c.id)).map((c) => ({ value: c.id, label: c.name })),
		years: years.map((y) => ({ value: String(y), label: String(y) })),
		contentRatings: [],
		resolutions: []
	};
}

/** Offsets of the first title per letter in title order, for the A–Z jump bar. */
export async function iptvLetterIndex(
	db: DB,
	userId: string,
	id: IptvLibraryId,
	filters: LibraryFilters
) {
	// In A–Z order; Z → A pages get it reversed (see lettersInOrder).
	const items = await iptvItems(db, userId, id, 'title', filters, 'asc');
	const index: { letter: string; offset: number; count: number }[] = [];
	items.forEach((item, offset) => {
		const letter = letterOf(item.title);
		const last = index.at(-1);
		if (last?.letter === letter) last.count++;
		else index.push({ letter, offset, count: 1 });
	});
	return index;
}

/** Lower case without accents. */
function fold(value: string) {
	return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Movies and shows of the chosen categories whose title has every word of the query. */
export async function searchIptv(db: DB, query: string, limit = 12) {
	const words = fold(query).split(/\s+/).filter(Boolean);
	if (!words.length || !providerAccount()) return { movies: [], shows: [] };
	const match = (titles: CatalogTitle[]) =>
		titles
			.map((t) => t.item)
			.filter((item) => {
				const title = fold(item.title);
				return words.every((w) => title.includes(w));
			})
			.sort((a, b) => {
				// Titles starting with the query first, then by title.
				const q = words.join(' ');
				const sa = fold(a.title).startsWith(q) ? 0 : 1;
				const sb = fold(b.title).startsWith(q) ? 0 : 1;
				return sa - sb || byTitle(a, b);
			})
			.slice(0, limit);
	const [movies, series] = await Promise.all([
		catalogTitles(db, 'movie'),
		catalogTitles(db, 'series')
	]);
	return { movies: withImdbRatings(match(movies)), shows: withImdbRatings(match(series)) };
}
