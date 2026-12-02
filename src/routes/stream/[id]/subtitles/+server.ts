import { error } from '@sveltejs/kit';
import { followFile } from '#lib/server/catchup/stream.js';
import { PlexError } from '#lib/server/plex/errors.js';
import { hlsRequest, plexOfPlayback, requireStreamPlayback } from '#lib/server/playback/relay.js';
import { TRANSCODE_BASE } from '#lib/server/playback/playlist.js';
import type { RequestHandler } from './$types';

const HEADERS = {
	'content-type': 'text/plain; charset=utf-8',
	'cache-control': 'private, no-store'
};

/**
 * The playback's selected subtitle: the sidecar file (direct play, or a PGS file), or PMS's
 * progressively converted subtitle stream for an HLS session (streamed through as it grows).
 */
export const GET: RequestHandler = async (event) => {
	const playback = requireStreamPlayback(event);
	if (playback.iptv) {
		// An IPTV title's subtitle, as ffmpeg writes it (WebVTT with item times).
		const file = playback.iptv.subtitles;
		if (!file) error(404, 'No subtitle selected');
		return new Response(followFile(file, playback.iptv.job, event.request.signal), {
			headers: { ...HEADERS, 'content-type': 'text/vtt; charset=utf-8' }
		});
	}
	const subtitle = playback.subtitle;
	// A rendition inside the HLS stream is fetched through the HLS relay, as part of the stream.
	if (!subtitle || subtitle.delivery === 'hls') error(404, 'No subtitle selected');
	const plex = plexOfPlayback(playback);

	if (subtitle.delivery === 'file') {
		const upstream = await plex.fetch(`/library/streams/${subtitle.streamId}`, {
			identity: playback.device,
			headers: { Accept: '*/*' },
			signal: event.request.signal
		});
		return new Response(upstream.body, {
			headers: subtitle.image ? { ...HEADERS, 'content-type': 'application/octet-stream' } : HEADERS
		});
	}

	const { query, headers } = hlsRequest(playback);
	const upstream = await plex
		.fetch(`${TRANSCODE_BASE}subtitles`, {
			query,
			headers: { ...headers, Accept: '*/*' },
			identity: playback.device,
			signal: event.request.signal,
			timeout: 30_000
		})
		.catch((cause) => {
			// PMS refuses (400) until the session's transcode has started; the player retries.
			if (cause instanceof PlexError && cause.status === 400) error(503, 'Subtitle not ready yet');
			throw cause;
		});
	return new Response(upstream.body, { headers: HEADERS });
};
