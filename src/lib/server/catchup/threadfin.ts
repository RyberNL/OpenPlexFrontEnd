import fs from 'node:fs';
import path from 'node:path';

/**
 * An Xtream Codes account: the provider's base URL and login. Server-side only, never logged or
 * sent to a browser.
 */
export type XtreamAccount = { base: string; username: string; password: string };

/** A Live TV channel as the IPTV provider knows it. */
export type ProviderChannel = { account: XtreamAccount; streamId: string };

/** `http://host[:port]/live/<user>/<pass>/<stream id>[.ext]`: Xtream Codes' live stream URL. */
const XTREAM_LIVE = /^(https?:\/\/[^/]+)\/live\/([^/]+)\/([^/]+)\/(\d+)(?:\.\w+)?$/;

/**
 * The provider stream of each active channel in Threadfin's channel mapping (xepg.json), by the
 * channel id Threadfin gives Plex (`x-channelID`, the Plex lineup's channel id). Channels whose
 * stream isn't an Xtream Codes URL are left out.
 */
export function parseXepg(json: unknown): Map<string, ProviderChannel> {
	const channels = new Map<string, ProviderChannel>();
	if (!json || typeof json !== 'object') return channels;
	for (const entry of Object.values(json as Record<string, unknown>)) {
		if (!entry || typeof entry !== 'object') continue;
		const { 'x-active': active, 'x-channelID': id, url } = entry as Record<string, unknown>;
		if (active !== true || (typeof id !== 'string' && typeof id !== 'number')) continue;
		const match = typeof url === 'string' ? XTREAM_LIVE.exec(url.trim()) : null;
		if (!match) continue;
		const [, base, username, password, streamId] = match;
		channels.set(String(id), {
			account: {
				base,
				username: decodeURIComponent(username),
				password: decodeURIComponent(password)
			},
			streamId
		});
	}
	return channels;
}

let cached: { file: string; mtimeMs: number; channels: Map<string, ProviderChannel> } | undefined;

/**
 * The provider channels from Threadfin's configuration directory, re-read when Threadfin saves a
 * new mapping. Empty when the directory or file can't be read.
 */
export function providerChannels(dir: string): Map<string, ProviderChannel> {
	const file = path.join(dir, 'xepg.json');
	let mtimeMs: number;
	try {
		mtimeMs = fs.statSync(file).mtimeMs;
	} catch {
		return new Map();
	}
	if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.channels;
	try {
		const channels = parseXepg(JSON.parse(fs.readFileSync(file, 'utf8')));
		cached = { file, mtimeMs, channels };
		return channels;
	} catch {
		// Mid-write or unreadable: try again next time.
		return new Map();
	}
}
