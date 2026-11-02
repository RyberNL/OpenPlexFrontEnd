import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDER_HEADERS, ProviderError } from './xtream';

/**
 * A recording being fetched from the provider and cut into HLS segments on disk, for the player
 * to play (and seek in) while the rest arrives. Providers send archives much faster than real
 * time, so the provider connection (often the account's only one) is free again after a few
 * minutes, while the programme plays on from disk.
 */
export type CatchupJob = {
	/** Directory with `index.m3u8` and its segments. */
	dir: string;
	/** Which provider account the download uses (for the one-connection limit). */
	account: string;
	/** The browser session (app session hash) whose playback it is, once it has one. */
	owner?: string;
	received: number;
	total: number | null;
	state: 'downloading' | 'done' | 'failed';
	/** Settles when the download has ended, either way. */
	finished: Promise<void>;
	/** Stops the download (if still running) and deletes the files. */
	discard: () => Promise<void>;
};

const jobs = new Set<CatchupJob>();

/** Counts a job (a download, or an IPTV title's transcode) as using its provider connection. */
export function trackJob(job: CatchupJob) {
	jobs.add(job);
}

/** When the app last let go of a provider connection, per account, and whose it was. */
const released = new Map<string, { owner?: string; at: number }>();

export function untrackJob(job: CatchupJob) {
	if (jobs.delete(job)) released.set(job.account, { owner: job.owner, at: Date.now() });
}

/**
 * Whether this browser session let go of a connection of this account moments ago (its player
 * restarting at a new position): the provider may still count it, but it is free.
 */
export function releasedRecently(account: string, owner: string, within = 15_000) {
	const last = released.get(account);
	return !!last && last.owner === owner && Date.now() - last.at < within;
}

/** The download running on a provider account, if any. */
export function activeDownload(account: string) {
	return [...jobs].find((job) => job.account === account && job.state === 'downloading');
}

/** ffmpeg: the provider's MPEG-TS on stdin, copied (not converted) into 6-second HLS segments. */
export function ffmpegArgs(dir: string) {
	return [
		'-nostdin',
		'-hide_banner',
		'-loglevel',
		'fatal',
		'-f',
		'mpegts',
		'-i',
		'pipe:0',
		// The picture and the main audio track; others are audio description or regional variants.
		'-map',
		'0:v:0',
		'-map',
		'0:a:0?',
		'-c',
		'copy',
		'-f',
		'hls',
		'-hls_time',
		'6',
		'-hls_playlist_type',
		'event',
		// Segments appear under their name only when complete.
		'-hls_flags',
		'temp_file',
		'-hls_segment_filename',
		path.join(dir, 's%05d.ts'),
		path.join(dir, 'index.m3u8')
	];
}

/** Times a dropped download is resumed (with a Range request) before giving up. */
const RESUMES = 3;

/**
 * Requests the recording (from byte `from` on). `cut()` drops this one request, for a stalled
 * transfer that is then resumed.
 */
async function open(url: string, from: number, signal: AbortSignal) {
	// The time limit is for the answer only: the body takes minutes.
	const answer = new AbortController();
	const own = new AbortController();
	const timer = setTimeout(() => answer.abort(), 20_000);
	let response: Response;
	try {
		response = await fetch(url, {
			headers: { ...PROVIDER_HEADERS, ...(from ? { Range: `bytes=${from}-` } : {}) },
			signal: AbortSignal.any([signal, answer.signal, own.signal])
		});
	} catch {
		throw new ProviderError('The IPTV provider could not be reached');
	} finally {
		clearTimeout(timer);
	}
	const type = response.headers.get('content-type') ?? '';
	if (!response.ok || !response.body || /json|html|text/.test(type)) {
		await response.body?.cancel().catch(() => {});
		throw new ProviderError(`The IPTV provider answered ${response.status}`);
	}
	if (from && response.status !== 206) {
		await response.body.cancel().catch(() => {});
		throw new ProviderError('The IPTV provider cannot resume the recording');
	}
	return { response, cut: () => own.abort() };
}

/** A transfer that sends nothing for this long is dropped and resumed. */
const STALL_AFTER = 30_000;

/**
 * Starts fetching a recording into `dir`. Resolves once the provider has started sending it, so a
 * refused stream (connection limit, programme gone) is an error the player can show.
 */
export async function startDownload(
	url: string,
	dir: string,
	account: string,
	ffmpeg = 'ffmpeg'
): Promise<CatchupJob> {
	const controller = new AbortController();
	const first = await open(url, 0, controller.signal);
	const head = first.response;
	let child: ChildProcessByStdio<Writable, null, Readable>;
	try {
		await fs.promises.mkdir(dir, { recursive: true });
		child = spawn(ffmpeg, ffmpegArgs(dir), { stdio: ['pipe', 'ignore', 'pipe'] });
		await new Promise((resolve, reject) => {
			child.once('spawn', resolve);
			child.once('error', reject);
		});
	} catch (error) {
		controller.abort();
		await head.body?.cancel().catch(() => {});
		await fs.promises.rm(dir, { recursive: true, force: true });
		throw new Error(`ffmpeg could not be started: ${(error as Error).message}`, {
			cause: error
		});
	}
	let stderr = '';
	child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2000)));
	const exited = new Promise<number | null>((resolve) => {
		child.on('error', () => resolve(-1));
		child.on('close', (code: number | null) => resolve(code));
	});
	child.stdin.on('error', () => {
		// ffmpeg went away; its exit reports why.
	});

	const total = Number(head.headers.get('content-length'));
	const job: CatchupJob = {
		dir,
		account,
		received: 0,
		total: total > 0 ? total : null,
		state: 'downloading',
		finished: Promise.resolve(),
		discard: async () => {
			controller.abort();
			child.kill('SIGKILL');
			untrackJob(job);
			await job.finished.catch(() => {});
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	};
	jobs.add(job);

	const write = (chunk: Uint8Array) =>
		new Promise<void>((resolve, reject) => {
			if (child.stdin.destroyed) return reject(new Error('ffmpeg closed its input'));
			if (child.stdin.write(chunk)) return resolve();
			child.stdin.once('drain', resolve);
			child.stdin.once('close', () => reject(new Error('ffmpeg closed its input')));
		});

	async function pump() {
		let request: Awaited<ReturnType<typeof open>> | null = first;
		let resumes = 0;
		while (request) {
			let lastChunkAt = Date.now();
			const current = request;
			const watchdog = setInterval(() => {
				if (Date.now() - lastChunkAt > STALL_AFTER) current.cut();
			}, 5_000);
			try {
				for await (const chunk of current.response.body as unknown as AsyncIterable<Uint8Array>) {
					lastChunkAt = Date.now();
					await write(chunk);
					job.received += chunk.length;
				}
				request = null;
			} catch (error) {
				if (controller.signal.aborted || child.stdin.destroyed) throw error;
				if (job.total !== null && job.received >= job.total) break;
				if (++resumes > RESUMES) throw error;
				request = await open(url, job.received, controller.signal);
			} finally {
				clearInterval(watchdog);
			}
		}
	}

	job.finished = (async () => {
		try {
			await pump();
		} catch {
			// What arrived still plays; ffmpeg finishes the playlist at the end of its input.
		}
		child.stdin.end();
		const code = await exited;
		if (controller.signal.aborted) return;
		const playlist = path.join(dir, 'index.m3u8');
		if (code === 0 && fs.existsSync(playlist)) {
			job.state = 'done';
		} else {
			job.state = 'failed';
			console.warn(
				`Catch-up download ended with ffmpeg exit code ${code}`,
				stderr.trim().slice(-500)
			);
			// The player stops waiting for more of a playlist that won't grow.
			await markEnded(playlist).catch(() => {});
		}
	})();
	return job;
}

async function markEnded(playlist: string) {
	const text = await fs.promises.readFile(playlist, 'utf8');
	if (!text.includes('#EXT-X-ENDLIST')) await fs.promises.appendFile(playlist, '#EXT-X-ENDLIST\n');
}

/** Removes downloads left behind by an earlier run of the app. */
export function clearDownloads(root: string) {
	fs.rmSync(root, { recursive: true, force: true });
}
