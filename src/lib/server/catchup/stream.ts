import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { CatchupJob } from './download';

const SEGMENT = /^s\d{5}\.ts$/;

/** How long a new download may take to produce its first segment. */
const FIRST_SEGMENT_WAIT = 30_000;

/**
 * Rewrites ffmpeg's playlist for the relay: segments under `/stream/<id>/hls/iptv/`, and
 * playback from the start (an EVENT playlist still growing would otherwise start at its end).
 */
export function rewriteCatchupPlaylist(text: string, streamId: string) {
	return text
		.split(/\r?\n/)
		.flatMap((line) => {
			const trimmed = line.trim();
			if (trimmed === '#EXTM3U') return [trimmed, '#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'];
			if (!trimmed || trimmed.startsWith('#')) return [line];
			return SEGMENT.test(trimmed) ? [`/stream/${streamId}/hls/iptv/${trimmed}`] : [];
		})
		.join('\n');
}

/**
 * The recording's playlist, once ffmpeg has written one (a new download needs a few seconds for
 * its first segment); null when none comes.
 */
export async function catchupPlaylist(job: CatchupJob, streamId: string, signal?: AbortSignal) {
	const file = path.join(job.dir, 'index.m3u8');
	const until = Date.now() + FIRST_SEGMENT_WAIT;
	for (;;) {
		const text = await fs.promises.readFile(file, 'utf8').catch(() => null);
		if (text !== null) return rewriteCatchupPlaylist(text, streamId);
		if (job.state !== 'downloading' || Date.now() > until || signal?.aborted) return null;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

/** One segment of the recording; null for anything that isn't one. */
export async function catchupSegment(job: CatchupJob, name: string) {
	if (!SEGMENT.test(name)) return null;
	const file = path.join(job.dir, name);
	const stat = await fs.promises.stat(file).catch(() => null);
	if (!stat?.isFile()) return null;
	return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
		headers: {
			'content-type': 'video/mp2t',
			'content-length': String(stat.size),
			'cache-control': 'private, no-store'
		}
	});
}

/**
 * A file ffmpeg is still writing (the subtitle of an IPTV title), streamed as it grows until the
 * job has ended and everything is sent.
 */
export function followFile(file: string, job: CatchupJob, signal?: AbortSignal) {
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			for (;;) {
				if (signal?.aborted) return controller.close();
				const ended = job.state !== 'downloading';
				const size = (await fs.promises.stat(file).catch(() => null))?.size ?? 0;
				if (size > sent) {
					const handle = await fs.promises.open(file, 'r');
					try {
						const chunk = Buffer.alloc(Math.min(size - sent, 256 * 1024));
						const { bytesRead } = await handle.read(chunk, 0, chunk.length, sent);
						sent += bytesRead;
						controller.enqueue(new Uint8Array(chunk.subarray(0, bytesRead)));
					} finally {
						await handle.close();
					}
					return;
				}
				if (ended) return controller.close();
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
		}
	});
}
