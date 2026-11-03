import type { MediaItem } from './plex-types';

/** Lower case without accents or punctuation, for telling titles apart. */
export function titleKey(title: string) {
	return title
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
}

/**
 * Labels items with their source (Plex or the IPTV provider) where a list has the same title
 * from both: same IMDb title, else same title and year. Other items are left as they are.
 */
export function labelSources<
	T extends Pick<MediaItem, 'id' | 'title' | 'year' | 'imdbId' | 'type'>
>(items: T[]): (T & { source?: 'Plex' | 'IPTV' })[] {
	const sourceOf = (item: T) => (item.id.startsWith('iptv-') ? 'IPTV' : 'Plex');
	const keysOf = (item: T) => [
		...(item.imdbId ? [`imdb:${item.imdbId}`] : []),
		`title:${item.type}:${titleKey(item.title)}:${item.year ?? ''}`
	];
	const sources = new Map<string, Set<string>>();
	for (const item of items) {
		for (const key of keysOf(item)) {
			sources.set(key, (sources.get(key) ?? new Set()).add(sourceOf(item)));
		}
	}
	return items.map((item) =>
		keysOf(item).some((key) => (sources.get(key)?.size ?? 0) > 1)
			? { ...item, source: sourceOf(item) }
			: item
	);
}
