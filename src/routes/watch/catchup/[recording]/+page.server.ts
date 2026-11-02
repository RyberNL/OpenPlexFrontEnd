import { error } from '@sveltejs/kit';
import { findRecording } from '#lib/server/catchup/catalog.js';
import { liveTv } from '#lib/server/plex/api.js';
import { channels } from '#lib/server/plex/livetv.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { PageServerLoad } from './$types';

/** A recorded programme of one of the user's Live TV channels, while the provider keeps it. */
export const load: PageServerLoad = async (event) => {
	const plex = userPlex(event);
	const dvr = await liveTv(plex);
	if (!dvr) error(404, 'Live TV is not set up on this server');
	const lineup = await channels(plex, dvr);
	const entry = await findRecording(
		lineup.map((c) => c.id),
		event.params.recording
	);
	if (!entry) error(404, 'This programme is no longer available');
	return {
		recording: entry.recording,
		channel: lineup.find((c) => c.id === entry.recording.channelId) ?? null
	};
};
