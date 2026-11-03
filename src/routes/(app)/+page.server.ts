import { labelSources } from '#lib/sources.js';
import { db } from '#lib/server/db/index.js';
import { iptvContinueWatching } from '#lib/server/iptv/details.js';
import { discover } from '#lib/server/plex/api.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const [plex, iptv] = await Promise.all([
		discover(userPlex(event)),
		iptvContinueWatching(db(), event.locals.user!.id).catch((error) => {
			console.warn('IPTV continue watching failed:', error);
			return [];
		})
	]);
	if (!iptv.length) return { discover: plex };
	// IPTV titles in progress join Plex's, the most recently watched first.
	const items = labelSources([...(plex.continueWatching?.items ?? []), ...iptv]).sort(
		(a, b) => (b.lastViewedAt ?? 0) - (a.lastViewedAt ?? 0)
	);
	return {
		discover: {
			...plex,
			continueWatching: {
				id: 'home.continue',
				title: 'Continue Watching',
				type: 'mixed',
				more: false,
				...plex.continueWatching,
				items
			}
		}
	};
};
