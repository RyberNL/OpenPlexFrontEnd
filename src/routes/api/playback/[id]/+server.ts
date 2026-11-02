import { error } from '@sveltejs/kit';
import { removePlayback } from '#lib/server/playback/sessions.js';
import { plexForPlayback, requirePlayback } from '#lib/server/playback/relay.js';
import { releaseTuner, stopTranscode } from '#lib/server/playback/timeline.js';
import type { RequestHandler } from './$types';

/** How far a catch-up recording's download is (the player shows it, and how far it can seek). */
export const GET: RequestHandler = async (event) => {
	const playback = requirePlayback(event);
	const job = playback.iptv?.job;
	if (!job) error(404, 'Not found');
	const fetched = job.state === 'done' ? 1 : job.total ? Math.min(1, job.received / job.total) : 0;
	return Response.json(
		{ state: job.state, fetched },
		{ headers: { 'cache-control': 'private, no-store' } }
	);
};

/**
 * Discards a playback being replaced (new offset, quality or stream, or another channel), stopping
 * its transcode, freeing its tuner and deleting its catch-up download. Awaited by the player before
 * tuning another channel.
 */
export const DELETE: RequestHandler = async (event) => {
	const playback = requirePlayback(event);
	removePlayback(playback.id);
	const plex = plexForPlayback(event);
	await Promise.allSettled([
		stopTranscode(plex, playback),
		releaseTuner(plex, playback),
		playback.iptv?.job.discard()
	]);
	return new Response(null, { status: 204 });
};
