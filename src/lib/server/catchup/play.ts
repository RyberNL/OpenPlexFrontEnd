import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { LiveChannel, Recording } from '#lib/plex-types.js';
import { describeUserAgent } from '#lib/user-agent.js';
import type { User } from '../auth/session';
import { config } from '../config';
import { liveTv } from '../plex/api';
import type { ClientIdentity } from '../plex/http';
import { channels } from '../plex/livetv';
import type { PlexSession } from '../plex/session';
import { UnavailableError } from '../playback/start';
import { allPlaybacks, createPlayback, newPlexSessionId } from '../playback/sessions';
import { endPlayback } from '../playback/timeline';
import { findRecording } from './catalog';
import { activeDownload, releasedRecently, startDownload } from './download';
import type { XtreamAccount } from './threadfin';
import { hasFreeConnection, ProviderError, timeshiftUrl } from './xtream';

export const catchupRequestSchema = z.object({
	recording: z.string().regex(/^[\w.-]{1,32}-\d{9,11}$/),
	deviceId: z.string().regex(/^[\w-]{8,64}$/)
});
export type CatchupRequest = z.infer<typeof catchupRequestSchema>;

/** The provider's connections are all in use (often a single one, maybe by Live TV). */
export class ProviderBusyError extends Error {
	constructor() {
		super('The IPTV provider allows no more streams right now');
		this.name = 'ProviderBusyError';
	}
}

export type CatchupInfo = {
	playbackId: string;
	src: string;
	kind: 'hls';
	streamOffset: 0;
	startAt: 0;
	recording: Recording;
	channel: LiveChannel | null;
	/** Length of the stream in ms: the programme plus a few minutes for overruns. */
	duration: number;
};

/** How long the provider gets to notice that a stream just stopped (Live TV left a moment ago). */
const RECHECK_AFTER = 3_000;

/**
 * Whether the provider has a connection to spare, asking twice: providers count a stream that
 * just stopped for a few more seconds. (Right after this browser's own download ended, it isn't
 * asked at all: the count would still include it.)
 */
async function connectionFree(account: XtreamAccount) {
	const ask = () => hasFreeConnection(account).catch(() => true);
	if (await ask()) return true;
	await new Promise((resolve) => setTimeout(resolve, RECHECK_AFTER));
	return ask();
}

/**
 * Makes sure the provider account has a connection for a new stream, and returns its key for the
 * job. Another stream of this account the app runs holds its connection: this browser's own
 * (left by a previous programme or title) gives way; someone else's doesn't.
 */
/** A probe of a title's file the app made on its own (for a details page), while it runs. */
let probing: Promise<unknown> | null = null;

/**
 * Runs a probe nobody is waiting to play: one at a time (null when one runs already), and a stream
 * starting meanwhile waits for it to end rather than finding the connection taken.
 */
export function probeQuietly<T>(task: () => Promise<T>): Promise<T | null> {
	if (probing) return Promise.resolve(null);
	const run = task().catch(() => null);
	probing = run;
	void run.finally(() => {
		if (probing === run) probing = null;
	});
	return run;
}

export async function claimProvider(
	plex: PlexSession,
	appSessionHash: string,
	account: XtreamAccount
) {
	const accountKey = `${account.base}|${account.username}`;
	if (probing) {
		await Promise.race([probing, new Promise((resolve) => setTimeout(resolve, 20_000))]);
	}
	const running = activeDownload(accountKey);
	if (running) {
		const owner = allPlaybacks().find((p) => p.iptv?.job === running);
		if (owner?.appSessionHash !== appSessionHash) throw new ProviderBusyError();
		await endPlayback(plex, owner);
	} else if (!releasedRecently(accountKey, appSessionHash) && !(await connectionFree(account))) {
		throw new ProviderBusyError();
	}
	return accountKey;
}

/**
 * Why the provider refused a stream: all its connections in use (busy), or something else (the
 * item is unavailable, with `message`).
 */
export async function refusal(account: XtreamAccount, message: string) {
	const free = await hasFreeConnection(account).catch(() => true);
	return free ? new UnavailableError(message) : new ProviderBusyError();
}

/** Where downloads go; emptied when the app starts. */
export function downloadsRoot() {
	return path.join(config().dataDir, 'catchup');
}

/**
 * Starts playing a recorded programme. Who may watch Live TV may watch its recordings, of the
 * channels in their own Plex lineup.
 */
export async function startCatchup(
	plex: PlexSession,
	user: User,
	appSessionHash: string,
	request: CatchupRequest,
	userAgent: string | null
): Promise<CatchupInfo> {
	const dvr = await liveTv(plex);
	if (!dvr) throw new UnavailableError('Live TV is not set up on this server');
	const lineup = await channels(plex, dvr);
	const entry = await findRecording(
		lineup.map((c) => c.id),
		request.recording
	);
	if (!entry) throw new UnavailableError('This programme is no longer available');
	const { account, streamId } = entry.provider;
	const accountKey = await claimProvider(plex, appSessionHash, account);

	const { url, minutes } = timeshiftUrl(account, streamId, entry.programme);
	let job;
	try {
		job = await startDownload(url, path.join(downloadsRoot(), randomUUID()), accountKey);
	} catch (e) {
		if (e instanceof ProviderError) {
			throw await refusal(account, 'The IPTV provider did not send the recording');
		}
		throw e;
	}

	const device: ClientIdentity = {
		clientIdentifier: `plex-web-${request.deviceId}`,
		deviceName: describeUserAgent(userAgent),
		platform: 'Web'
	};
	const duration = minutes * 60_000;
	job.owner = appSessionHash;
	const session = createPlayback({
		plexSession: newPlexSessionId(),
		appSessionHash,
		userId: user.id,
		ratingKey: '',
		mediaIndex: 0,
		partIndex: 0,
		partId: 0,
		partKey: '',
		method: 'directstream',
		reason: undefined,
		quality: 'original',
		caps: {
			containers: [],
			video: [],
			audio: [],
			hdr: false,
			nativeHls: false,
			mse: true
		},
		device,
		streamOffset: 0,
		startAt: 0,
		duration,
		subtitleMode: 'none',
		subtitle: null,
		watchedAt: null,
		iptv: { itemId: entry.recording.id, job }
	});
	return {
		playbackId: session.id,
		src: `/stream/${session.id}/master.m3u8`,
		kind: 'hls',
		streamOffset: 0,
		startAt: 0,
		recording: entry.recording,
		channel: lineup.find((c) => c.id === entry.recording.channelId) ?? null,
		duration
	};
}
