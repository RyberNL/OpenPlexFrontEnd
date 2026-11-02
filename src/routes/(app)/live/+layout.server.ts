import { catchupChannels } from '#lib/server/catchup/catalog.js';
import { liveTv } from '#lib/server/plex/api.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { LayoutServerLoad } from './$types';

/**
 * The DVR every Live TV page works with (null when the server has none), and whether recorded
 * programmes can be watched again (IPTV catch-up).
 */
export const load: LayoutServerLoad = async (event) => ({
	dvr: await liveTv(userPlex(event)),
	catchup: catchupChannels().size > 0
});
