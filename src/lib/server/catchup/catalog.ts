import type { Recording } from '#lib/plex-types.js';
import { config } from '../config';
import { providerChannels, type ProviderChannel } from './threadfin';
import { archive, type ArchivedProgramme } from './xtream';

/** A recording with what the server needs to fetch it. */
export type CatalogEntry = {
	recording: Recording;
	programme: ArchivedProgramme;
	provider: ProviderChannel;
};

/** The provider channels catch-up can use; empty when catch-up isn't set up. */
export function catchupChannels(): Map<string, ProviderChannel> {
	const dir = config().threadfinDir;
	return dir ? providerChannels(dir) : new Map();
}

export function recordingId(channelId: string, beginsAt: number) {
	return `${channelId}-${Math.floor(beginsAt / 1000)}`;
}

/** Splits a recording id; null when malformed. */
export function parseRecordingId(id: string) {
	const match = /^([\w.-]{1,32})-(\d{9,11})$/.exec(id);
	return match ? { channelId: match[1], beginsAt: Number(match[2]) * 1000 } : null;
}

/** The archive changes as programmes end; a provider listing is reused for this long. */
const CACHE_TTL = 10 * 60_000;
const cache = new Map<string, { at: number; entries: Promise<CatalogEntry[]> }>();

/** For tests. */
export function clearCatalogCache() {
	cache.clear();
}

function channelArchive(channelId: string, provider: ProviderChannel, now: number) {
	const key = `${channelId}|${provider.account.base}|${provider.streamId}`;
	const hit = cache.get(key);
	if (hit && now - hit.at < CACHE_TTL) return hit.entries;
	const entries = archive(provider.account, provider.streamId, now).then((programmes) =>
		programmes.map((programme) => ({
			recording: {
				id: recordingId(channelId, programme.beginsAt),
				channelId,
				title: programme.title,
				summary: programme.summary,
				beginsAt: programme.beginsAt,
				endsAt: programme.endsAt
			},
			programme,
			provider
		}))
	);
	cache.set(key, { at: now, entries });
	entries.catch(() => cache.delete(key));
	return entries;
}

/**
 * The recorded programmes of the given channels (the user's Live TV lineup), oldest first. A
 * channel whose provider can't be reached just has none.
 */
export async function catalog(channelIds: string[], now = Date.now()): Promise<CatalogEntry[]> {
	const providers = catchupChannels();
	const lists = await Promise.all(
		channelIds.map((id) => {
			const provider = providers.get(id);
			if (!provider) return [];
			return channelArchive(id, provider, now).catch((error) => {
				console.warn(`Catch-up listing for channel ${id} failed:`, error.message);
				return [];
			});
		})
	);
	return lists.flat().sort((a, b) => a.recording.beginsAt - b.recording.beginsAt);
}

/** One recording, if it is still in the archive of a channel in the given lineup. */
export async function findRecording(channelIds: string[], id: string, now = Date.now()) {
	const parsed = parseRecordingId(id);
	if (!parsed || !channelIds.includes(parsed.channelId)) return null;
	const entries = await catalog([parsed.channelId], now);
	return entries.find((e) => e.recording.id === id) ?? null;
}

/** Lower case without accents, for matching titles the way people type them. */
function fold(text: string) {
	return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Recordings whose title contains every word of the query, newest first. */
export function matchRecordings(entries: CatalogEntry[], query: string, limit = 20) {
	const words = fold(query).split(/\s+/).filter(Boolean);
	if (!words.length) return [];
	return entries
		.map((e) => e.recording)
		.filter((r) => {
			const title = fold(r.title);
			return words.every((w) => title.includes(w));
		})
		.sort((a, b) => b.beginsAt - a.beginsAt)
		.slice(0, limit);
}
