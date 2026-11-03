import { error } from '@sveltejs/kit';
import { db } from '#lib/server/db/index.js';
import { isIptvId } from '#lib/server/iptv/catalog.js';
import { iptvItemPage, iptvTitlesOf } from '#lib/server/iptv/details.js';
import { iptvMedia } from '#lib/server/iptv/play.js';
import { setIptvWatched } from '#lib/server/iptv/progress.js';
import type { MediaVersion } from '#lib/plex-types.js';
import { children, itemDetails, nextEpisode, setWatched } from '#lib/server/plex/api.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	if (isIptvId(event.params.id)) {
		// The IPTV provider's titles (see /library/iptv-…), with progress the app keeps.
		const page = await iptvItemPage(db(), event.locals.user!.id, event.params.id);
		if (!page) error(404, 'This title is not available.');
		// Quality, audio and subtitles of the file follow when known (it may need probing first).
		const playable = page.item.type === 'movie' || page.item.type === 'episode';
		const media: Promise<MediaVersion | null> | null = playable
			? iptvMedia(db(), page.item.id).catch(() => null)
			: null;
		const { item, seasons, episodes, next } = page;
		return { item, seasons, episodes, next, media };
	}
	const plex = userPlex(event);
	const item = await itemDetails(plex, event.params.id);
	if (!item) error(404, 'This item does not exist or you do not have access to it.');

	if (item.type === 'show') {
		const [seasons, next] = await Promise.all([
			children(plex, item.id),
			nextEpisode(plex, item.id)
		]);
		return { item, seasons, next, episodes: [], media: null };
	}
	if (item.type === 'season') {
		return {
			item,
			episodes: await children(plex, item.id),
			seasons: [],
			next: null,
			media: null
		};
	}
	return {
		item,
		seasons: [],
		episodes: [],
		next: null,
		media: null
	};
};

export const actions: Actions = {
	watched: async (event) => {
		const watched = (await event.request.formData()).get('watched') === '1';
		if (isIptvId(event.params.id)) {
			const titles = await iptvTitlesOf(db(), event.params.id);
			setIptvWatched(db(), event.locals.user!.id, titles, watched);
		} else {
			await setWatched(userPlex(event), event.params.id, watched);
		}
		return { watched };
	}
};
