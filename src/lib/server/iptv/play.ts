import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { MediaItem, Stream } from '#lib/plex-types.js';
import { METHOD_LABELS, type Quality } from '#lib/playback.js';
import { describeUserAgent } from '#lib/user-agent.js';
import type { User } from '../auth/session';
import { claimProvider, refusal } from '../catchup/play';
import { config } from '../config';
import type { DB } from '../db';
import type { ClientIdentity } from '../plex/http';
import type { PlexSession } from '../plex/session';
import { createPlayback, newPlexSessionId } from '../playback/sessions';
import { UnavailableError, type PlaybackInfo, type StartRequest } from '../playback/start';
import { iptvItemDetails, movieDetails, parseIptvId, seriesDetails } from './details';
import { progressOf, WATCHED_AT, withProgress } from './progress';
import { providerAccount } from './provider';
import {
	hardwareEncoding,
	planFor,
	probe,
	ProbeError,
	startTranscode,
	transcodeArgs,
	type Plan,
	type Probe
} from './transcode';

/** Where titles are transcoded to; emptied when the app starts. */
export function transcodesRoot() {
	return path.join(config().dataDir, 'iptv');
}

/** The provider URL of a movie or episode (with the account login: server-side only). */
async function source(db: DB, id: string) {
	const account = providerAccount();
	const parsed = parseIptvId(id);
	if (!account || !parsed) return null;
	const user = encodeURIComponent(account.username);
	const pass = encodeURIComponent(account.password);
	if (parsed.kind === 'movie') {
		const movie = await movieDetails(db, account, id);
		if (!movie) return null;
		const ext = movie.extension ?? 'mp4';
		return {
			account,
			item: movie.item,
			url: `${account.base}/movie/${user}/${pass}/${parsed.streamId}.${ext}`
		};
	}
	if (parsed.kind === 'episode') {
		const series = await seriesDetails(db, account, parsed.seriesId);
		const episode = series?.episodes.find((e) => e.id === id);
		const item = episode && (await iptvItemDetails(db, id));
		if (!episode || !item) return null;
		const ext = episode.extension ?? 'mp4';
		return {
			account,
			item,
			url: `${account.base}/series/${user}/${pass}/${parsed.episodeId}.${ext}`
		};
	}
	return null;
}

/** Probes are reused for a while: they cost a provider request. */
const PROBE_TTL = 3600_000;
const probes = new Map<string, { at: number; probe: Promise<Probe> }>();

function probeOnce(id: string, url: string) {
	const hit = probes.get(id);
	if (hit && Date.now() - hit.at < PROBE_TTL) return hit.probe;
	const result = probe(url);
	probes.set(id, { at: Date.now(), probe: result });
	result.catch(() => probes.delete(id));
	if (probes.size > 500) probes.delete(probes.keys().next().value!);
	return result;
}

/** Audio and subtitle choices per user and title, for as long as the app runs. */
const choices = new Map<string, { audio?: number; subtitle?: number | null }>();

/** Stream ids the browser sees are ffprobe's index + 1 (0 means "subtitles off"). */
const streamId = (index: number) => index + 1;

/** Saves an audio/subtitle choice (stream ids as the browser sees them; subtitle 0 = off). */
export function chooseIptvStreams(
	userId: string,
	itemId: string,
	streams: { audioStreamId?: number; subtitleStreamId?: number }
) {
	const key = `${userId}:${itemId}`;
	const choice = { ...choices.get(key) };
	if (streams.audioStreamId !== undefined) choice.audio = streams.audioStreamId - 1;
	if (streams.subtitleStreamId !== undefined) {
		choice.subtitle = streams.subtitleStreamId === 0 ? null : streams.subtitleStreamId - 1;
	}
	choices.set(key, choice);
}

const DUTCH = new Set(['dut', 'nld', 'nl']);

/**
 * The subtitle to show unless the user chose: a forced or default one, else Dutch subtitles for
 * audio in another language (most of this provider's audience reads Dutch).
 */
export function defaultSubtitle(probe: Probe, audioIndex: number | undefined) {
	const forced = probe.subtitles.find((s) => s.forced) ?? probe.subtitles.find((s) => s.default);
	if (forced) return forced.index;
	const audio = probe.audio.find((a) => a.index === audioIndex) ?? probe.audio[0];
	if (audio?.language && DUTCH.has(audio.language)) return null;
	return probe.subtitles.find((s) => s.language && DUTCH.has(s.language))?.index ?? null;
}

const LANGUAGE_CODES: Record<string, string> = {
	dut: 'nl',
	nld: 'nl',
	eng: 'en',
	ger: 'de',
	deu: 'de',
	fre: 'fr',
	fra: 'fr',
	spa: 'es',
	ita: 'it',
	por: 'pt',
	tur: 'tr',
	ara: 'ar',
	pol: 'pl',
	rus: 'ru',
	jpn: 'ja',
	kor: 'ko',
	chi: 'zh',
	zho: 'zh',
	hin: 'hi',
	swe: 'sv',
	dan: 'da',
	nor: 'no',
	fin: 'fi'
};
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

function languageName(code?: string) {
	if (!code) return undefined;
	try {
		return languageNames.of(LANGUAGE_CODES[code] ?? code);
	} catch {
		return code.toUpperCase();
	}
}

/** The title's file as a Plex-like version, so the player's menus and info panel work. */
export function versionOf(
	probe: Probe,
	plan: Plan,
	duration?: number
): MediaItem['versions'][number] {
	const v = probe.video;
	const streams: Stream[] = [];
	if (v) {
		streams.push({
			id: streamId(v.index),
			type: 'video',
			codec: v.codec,
			selected: true,
			default: true,
			forced: false,
			external: false
		});
	}
	for (const a of probe.audio) {
		const language = languageName(a.language);
		streams.push({
			id: streamId(a.index),
			type: 'audio',
			codec: a.codec,
			channels: a.channels,
			language,
			languageCode: a.language,
			title: a.title,
			displayTitle: [
				language ?? 'Unknown',
				a.codec.toUpperCase(),
				a.channels ? `${a.channels} ch` : ''
			]
				.filter(Boolean)
				.join(' · '),
			selected: a.index === plan.audio?.index,
			default: a.default,
			forced: false,
			external: false
		});
	}
	for (const s of probe.subtitles) {
		const language = languageName(s.language);
		streams.push({
			id: streamId(s.index),
			type: 'subtitle',
			codec: s.codec,
			language,
			languageCode: s.language,
			title: s.title,
			displayTitle: [language ?? 'Unknown', s.title, s.forced ? 'Forced' : '']
				.filter(Boolean)
				.join(' · '),
			selected: s.index === plan.subtitle?.index,
			default: s.default,
			forced: s.forced,
			external: false
		});
	}
	const height = v?.height;
	return {
		id: 1,
		duration,
		width: v?.width,
		height,
		container: probe.container,
		videoCodec: v?.codec,
		audioCodec: probe.audio.find((a) => a.index === plan.audio?.index)?.codec,
		resolution: height
			? height >= 2000
				? '4K'
				: height >= 1000
					? '1080p'
					: height >= 700
						? '720p'
						: 'SD'
			: undefined,
		parts: [
			{ id: 1, duration, container: probe.container, accessible: true, previews: false, streams }
		]
	};
}

/**
 * Starts a movie or episode of the IPTV provider: probed, then copied (H.264) or converted by
 * ffmpeg from `offset` into HLS, served like a catch-up recording. Seeking outside what has been
 * converted starts a new playback at that point (the player does that, as for Plex streams).
 */
export async function startIptvPlayback(
	db: DB,
	plex: PlexSession,
	user: User,
	appSessionHash: string,
	request: StartRequest,
	userAgent: string | null
): Promise<PlaybackInfo> {
	const found = await source(db, request.ratingKey);
	if (!found) throw new UnavailableError('This title is not available from the IPTV provider.');
	const accountKey = await claimProvider(plex, appSessionHash, found.account);

	let info: Probe;
	try {
		info = await probeOnce(found.item.id, found.url);
	} catch (e) {
		if (e instanceof ProbeError) throw await refusal(found.account, e.message);
		throw e;
	}
	if (!info.video) throw new UnavailableError('This file has no picture.');

	const choice = choices.get(`${user.id}:${found.item.id}`) ?? {};
	const quality = request.quality as Quality;
	const hardware = await hardwareEncoding();
	const audioIndex = choice.audio ?? (info.audio.find((a) => a.default) ?? info.audio[0])?.index;
	const plan = planFor(info, {
		quality,
		audio: audioIndex,
		subtitle: choice.subtitle !== undefined ? choice.subtitle : defaultSubtitle(info, audioIndex),
		hardware
	});

	const duration = info.duration ?? found.item.duration;
	const resumeAt =
		request.from === 'resume'
			? (progressOf(db, user.id, [found.item.id]).get(found.item.id)?.offset ?? 0)
			: 0;
	const offset = Math.max(
		0,
		Math.min(request.offset ?? resumeAt, duration ? duration - 5_000 : Infinity)
	);
	const dir = path.join(transcodesRoot(), randomUUID());
	const job = await startTranscode(
		transcodeArgs(found.url, plan, { offset: offset / 1000, dir, hardware }),
		dir,
		accountKey
	);

	const device: ClientIdentity = {
		clientIdentifier: `plex-web-${request.deviceId}`,
		deviceName: describeUserAgent(userAgent),
		platform: 'Web'
	};
	const method = plan.video.copy ? 'directstream' : 'transcode';
	const version = versionOf(info, plan, duration);
	const [item] = withProgress(db, user.id, [{ ...found.item, duration, versions: [version] }]);
	job.owner = appSessionHash;
	const session = createPlayback({
		plexSession: newPlexSessionId(),
		appSessionHash,
		userId: user.id,
		ratingKey: item.id,
		mediaIndex: 0,
		partIndex: 0,
		partId: 1,
		partKey: '',
		method,
		reason: plan.reason,
		quality,
		caps: request.caps,
		device,
		streamOffset: offset,
		startAt: offset,
		duration: duration ?? 0,
		subtitleMode: 'none',
		subtitle: null,
		watchedAt: duration ? Math.floor(duration * WATCHED_AT) : null,
		iptv: {
			itemId: item.id,
			job,
			subtitles: plan.subtitle ? path.join(dir, 'subs.vtt') : undefined
		}
	});
	return {
		playbackId: session.id,
		src: `/stream/${session.id}/master.m3u8`,
		kind: 'hls',
		method,
		methodLabel: METHOD_LABELS[method],
		reason: plan.reason,
		streamOffset: offset,
		startAt: offset,
		quality,
		versionId: version.id,
		subtitle: plan.subtitle
			? {
					streamId: streamId(plan.subtitle.index),
					codec: 'vtt',
					url: `/stream/${session.id}/subtitles`
				}
			: null,
		previews: null,
		item
	};
}
