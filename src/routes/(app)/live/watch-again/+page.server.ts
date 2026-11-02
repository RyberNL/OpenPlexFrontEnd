import { error } from '@sveltejs/kit';
import { catalog } from '#lib/server/catchup/catalog.js';
import { channels } from '#lib/server/plex/livetv.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { PageServerLoad } from './$types';

/**
 * The channels with recorded programmes (IPTV catch-up), and the recordings of the one picked
 * (`?channel=`, else the first).
 */
export const load: PageServerLoad = async (event) => {
	const { dvr, catchup } = await event.parent();
	if (!dvr || !catchup) error(404, 'Watching again is not set up on this server');
	const lineup = await channels(userPlex(event), dvr);
	const entries = await catalog(lineup.map((c) => c.id));
	const withRecordings = lineup.filter((c) => entries.some((e) => e.recording.channelId === c.id));
	const wanted = event.url.searchParams.get('channel');
	const channel = withRecordings.find((c) => c.id === wanted) ?? withRecordings[0] ?? null;
	return {
		channels: withRecordings,
		channel,
		recordings: entries.filter((e) => e.recording.channelId === channel?.id).map((e) => e.recording)
	};
};
