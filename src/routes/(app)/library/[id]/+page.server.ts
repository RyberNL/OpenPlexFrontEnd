import { error } from '@sveltejs/kit';
import {
	lettersInOrder,
	sortChoices,
	letterIndex,
	library,
	libraryOptions,
	libraryPage,
	parseLibraryQuery
} from '#lib/server/plex/api.js';
import { db } from '#lib/server/db/index.js';
import {
	IPTV_LIBRARIES,
	iptvLetterIndex,
	iptvLibraries,
	iptvLibraryOptions,
	iptvLibraryPage,
	isIptvLibrary
} from '#lib/server/iptv/catalog.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { PageServerLoad } from './$types';

const PAGE_SIZE = 60;

export const load: PageServerLoad = async (event) => {
	const id = event.params.id;
	if (isIptvLibrary(id)) {
		if (!iptvLibraries(db()).some((l) => l.id === id)) error(404, 'This library does not exist.');
		const { sort, dir, filters } = parseLibraryQuery(event.url.searchParams);
		const [page, options, letters] = await Promise.all([
			iptvLibraryPage(db(), event.locals.user!.id, id, {
				sort,
				dir,
				filters,
				offset: 0,
				size: PAGE_SIZE
			}),
			iptvLibraryOptions(db(), id),
			sort === 'title'
				? iptvLetterIndex(db(), event.locals.user!.id, id, filters).then((index) =>
						lettersInOrder(index, dir)
					)
				: Promise.resolve([])
		]);
		const { title, type } = IPTV_LIBRARIES[id];
		return {
			library: { id, type, title },
			page,
			options,
			letters,
			sort,
			dir,
			filters,
			// The provider lists no durations; the other sorts work.
			sorts: sortChoices(['duration']),
			/** The provider's other library, to switch to. */
			iptv: iptvLibraries(db()).filter((l) => l.id !== id)
		};
	}

	const plex = userPlex(event);
	const lib = await library(plex, event.params.id);
	if (!lib) error(404, 'This library does not exist or you do not have access to it.');

	const { sort, dir, filters } = parseLibraryQuery(event.url.searchParams);
	const [page, options, letters] = await Promise.all([
		libraryPage(plex, lib.id, { sort, dir, filters, offset: 0, size: PAGE_SIZE }),
		libraryOptions(plex, lib.id, lib.type),
		sort === 'title'
			? letterIndex(plex, lib.id, filters).then((index) => lettersInOrder(index, dir))
			: Promise.resolve([])
	]);
	return {
		library: lib,
		page,
		options,
		letters,
		sort,
		dir,
		filters,
		sorts: sortChoices(),
		iptv: []
	};
};
