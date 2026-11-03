import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { QUALITY_PRESETS, type Quality } from '#lib/playback.js';
// The provider-connection bookkeeping lives with the catch-up downloads.
import { trackJob as track, untrackJob as untrack, type CatchupJob } from '../catchup/download';
import { PROVIDER_HEADERS } from '../catchup/xtream';

const run = promisify(execFile);

/** What a provider file holds, from ffprobe. Stream indexes are ffprobe's (and ffmpeg's `0:<i>`). */
export type Probe = {
	/** ms */
	duration?: number;
	container?: string;
	video?: {
		index: number;
		codec: string;
		pixFmt?: string;
		width?: number;
		height?: number;
	};
	audio: {
		index: number;
		codec: string;
		channels?: number;
		language?: string;
		title?: string;
		default: boolean;
	}[];
	subtitles: {
		index: number;
		codec: string;
		language?: string;
		title?: string;
		default: boolean;
		forced: boolean;
	}[];
};

/** Subtitle formats ffmpeg turns into WebVTT; image subtitles (PGS, VobSub) can't be. */
const TEXT_SUBTITLES = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);

type RawStream = {
	index: number;
	codec_type?: string;
	codec_name?: string;
	pix_fmt?: string;
	width?: number;
	height?: number;
	channels?: number;
	disposition?: { default?: number; forced?: number; attached_pic?: number };
	tags?: { language?: string; title?: string };
};

/** Reads ffprobe's JSON. Only the first real video stream counts (not cover art). */
export function parseProbe(json: {
	streams?: RawStream[];
	format?: { duration?: string; format_name?: string };
}): Probe {
	const streams = json.streams ?? [];
	const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
	const language = (s: RawStream) =>
		s.tags?.language && s.tags.language !== 'und' ? s.tags.language : undefined;
	const seconds = Number(json.format?.duration);
	return {
		duration: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
		container: json.format?.format_name?.split(',')[0],
		video: video && {
			index: video.index,
			codec: video.codec_name ?? 'unknown',
			pixFmt: video.pix_fmt,
			width: video.width,
			height: video.height
		},
		audio: streams
			.filter((s) => s.codec_type === 'audio')
			.map((s) => ({
				index: s.index,
				codec: s.codec_name ?? 'unknown',
				channels: s.channels,
				language: language(s),
				title: s.tags?.title,
				default: !!s.disposition?.default
			})),
		subtitles: streams
			.filter((s) => s.codec_type === 'subtitle' && TEXT_SUBTITLES.has(s.codec_name ?? ''))
			.map((s) => ({
				index: s.index,
				codec: s.codec_name ?? 'unknown',
				language: language(s),
				title: s.tags?.title,
				default: !!s.disposition?.default,
				forced: !!s.disposition?.forced
			}))
	};
}

/** Probes a provider file (its first few MB). The URL holds the account login: never logged. */
export async function probe(url: string, ffprobe = 'ffprobe'): Promise<Probe> {
	try {
		const { stdout } = await run(
			ffprobe,
			[
				'-v',
				'error',
				'-user_agent',
				PROVIDER_HEADERS['User-Agent'],
				'-rw_timeout',
				'15000000',
				'-print_format',
				'json',
				'-show_format',
				'-show_streams',
				url
			],
			{ timeout: 45_000, maxBuffer: 4 * 1024 * 1024 }
		);
		return parseProbe(JSON.parse(stdout));
	} catch {
		throw new ProbeError();
	}
}

export class ProbeError extends Error {
	constructor() {
		super('The file could not be read from the IPTV provider');
		this.name = 'ProbeError';
	}
}

/** How a title is turned into what every browser (and a Chromecast) plays: H.264 + AAC in HLS. */
export type Plan = {
	video: { copy: true } | { copy: false; height: number; bitrate: number };
	audio: { index: number; copy: boolean } | null;
	subtitle: { index: number } | null;
	/** Why the server converts something, for the player's info panel. */
	reason?: string;
};

/** Software encoding on a small server: no more than this many lines. */
export const SOFTWARE_MAX_HEIGHT = 720;

export function planFor(
	probe: Probe,
	options: { quality: Quality; audio?: number; subtitle?: number | null; hardware: Hardware }
): Plan {
	const preset = QUALITY_PRESETS[options.quality];
	const presetHeight = preset.resolution ? Number(preset.resolution.split('x')[1]) : undefined;
	const v = probe.video;
	const h264 =
		v?.codec === 'h264' && (!v.pixFmt || v.pixFmt === 'yuv420p' || v.pixFmt === 'yuvj420p');
	const reasons: string[] = [];
	let video: Plan['video'];
	if (h264 && options.quality === 'original') {
		video = { copy: true };
	} else {
		const source = v?.height ?? 1080;
		const cap = Math.min(presetHeight ?? 1080, options.hardware ? 1080 : SOFTWARE_MAX_HEIGHT);
		// Even heights only (H.264 4:2:0).
		const height = Math.max(144, Math.min(source, cap) - (Math.min(source, cap) % 2));
		video = {
			copy: false,
			height,
			bitrate: preset.maxVideoBitrate ?? (height > 720 ? 8000 : 4000)
		};
		reasons.push(
			h264
				? `Video is converted to ${preset.label}`
				: `${(v?.codec ?? 'The').toUpperCase()} video is converted to H.264`
		);
	}
	const audio =
		probe.audio.find((a) => a.index === options.audio) ??
		probe.audio.find((a) => a.default) ??
		probe.audio[0];
	const audioCopy = !!audio && audio.codec === 'aac' && (audio.channels ?? 2) <= 2;
	if (audio && !audioCopy) reasons.push(`${audio.codec.toUpperCase()} audio is converted to AAC`);
	const subtitle =
		options.subtitle === null
			? undefined
			: probe.subtitles.find((s) => s.index === options.subtitle);
	return {
		video,
		audio: audio ? { index: audio.index, copy: audioCopy } : null,
		subtitle: subtitle ? { index: subtitle.index } : null,
		reason: reasons.length ? reasons.join('; ') : undefined
	};
}

const HW_DEVICE = '/dev/dri/renderD128';

/**
 * How the GPU encodes, if it can: with a bitrate (`vbr`), or only at a fixed quality (`cqp`; some
 * Intel drivers support nothing else). `false`: no GPU encoding.
 */
export type Hardware = false | 'vbr' | 'cqp';

/** ffmpeg's rate control for a GPU encode in this mode. */
function gpuRate(mode: 'vbr' | 'cqp', bitrate: number) {
	return mode === 'vbr'
		? ['-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`]
		: ['-rc_mode', 'CQP', '-qp', '24'];
}

let hardware: Promise<Hardware> | undefined;

/** Whether (and how) ffmpeg can encode H.264 on the GPU (VA-API), tried once. */
export function hardwareEncoding(ffmpeg = 'ffmpeg'): Promise<Hardware> {
	hardware ??= (async () => {
		if (process.env.IPTV_HARDWARE === 'off' || !fs.existsSync(HW_DEVICE)) return false;
		for (const mode of ['vbr', 'cqp'] as const) {
			try {
				await run(
					ffmpeg,
					[
						'-hide_banner',
						'-loglevel',
						'error',
						'-init_hw_device',
						`vaapi=va:${HW_DEVICE}`,
						'-filter_hw_device',
						'va',
						'-f',
						'lavfi',
						'-i',
						'testsrc2=size=320x240:rate=25',
						'-frames:v',
						'5',
						'-vf',
						'format=nv12,hwupload',
						'-c:v',
						'h264_vaapi',
						...gpuRate(mode, 2000),
						'-f',
						'null',
						'-'
					],
					{ timeout: 20_000 }
				);
				return mode;
			} catch {
				// Next mode, or none.
			}
		}
		return false;
	})();
	return hardware;
}

/**
 * ffmpeg reading the provider file from `offset` (s) into HLS in `dir`, and the subtitle (if any)
 * into `subs.vtt` with item times. Reads at most 4× real time: the provider connection then isn't
 * pulling a whole film onto disk within minutes.
 */
export function transcodeArgs(
	url: string,
	plan: Plan,
	options: { offset: number; dir: string; hardware: Hardware }
) {
	const { video, audio, subtitle } = plan;
	const gpu = !video.copy ? options.hardware : false;
	const encodeOnGpu = !!gpu;
	const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
	if (encodeOnGpu) args.push('-init_hw_device', `vaapi=va:${HW_DEVICE}`, '-filter_hw_device', 'va');
	args.push(
		'-user_agent',
		PROVIDER_HEADERS['User-Agent'],
		'-reconnect',
		'1',
		'-reconnect_on_network_error',
		'1',
		'-reconnect_delay_max',
		'5',
		'-rw_timeout',
		'30000000',
		'-readrate',
		'4'
	);
	if (options.offset > 0) args.push('-ss', options.offset.toFixed(3));
	// Item times throughout (the file's own timestamps, counted from its start): the subtitle's
	// cues then line up with the picture, which, copied, starts at the keyframe before `offset`.
	args.push('-copyts', '-start_at_zero');
	args.push('-i', url, '-map', '0:V:0?');
	if (audio) args.push('-map', `0:${audio.index}`);

	if (video.copy) {
		args.push('-c:v', 'copy');
	} else if (encodeOnGpu) {
		args.push(
			'-vf',
			`format=nv12,hwupload,scale_vaapi=w=-2:h=${video.height}`,
			'-c:v',
			'h264_vaapi',
			...gpuRate(gpu as 'vbr' | 'cqp', video.bitrate),
			'-g',
			'50'
		);
	} else {
		args.push(
			'-vf',
			`scale=-2:${video.height}`,
			'-c:v',
			'libx264',
			'-preset',
			'veryfast',
			'-crf',
			'23',
			'-maxrate',
			`${video.bitrate}k`,
			'-bufsize',
			`${video.bitrate * 2}k`,
			'-pix_fmt',
			'yuv420p',
			'-g',
			'50'
		);
	}
	if (audio)
		args.push(
			'-c:a',
			audio.copy ? 'copy' : 'aac',
			...(audio.copy ? [] : ['-ac', '2', '-b:a', '192k'])
		);
	args.push(
		// No muxer delay: the first segment's timestamp is where the stream starts (see streamStart).
		'-muxdelay',
		'0',
		'-f',
		'hls',
		'-hls_time',
		'6',
		'-hls_playlist_type',
		'event',
		'-hls_flags',
		'temp_file',
		'-hls_segment_filename',
		path.join(options.dir, 's%05d.ts'),
		path.join(options.dir, 'index.m3u8')
	);
	if (subtitle) {
		args.push(
			'-map',
			`0:${subtitle.index}`,
			'-c:s',
			'webvtt',
			'-f',
			'webvtt',
			'-flush_packets',
			'1',
			path.join(options.dir, 'subs.vtt')
		);
	}
	return args;
}

/**
 * Where (item time, ms) the stream ffmpeg writes in `dir` starts: its first segment's first
 * timestamp. Copied video can't start at any frame, only at a keyframe, often seconds before the
 * requested point. Null when it can't be told (no segment within `wait`).
 */
export async function streamStart(
	job: CatchupJob,
	options: { wait?: number; ffprobe?: string } = {}
): Promise<number | null> {
	const first = path.join(job.dir, 's00000.ts');
	const until = Date.now() + (options.wait ?? 30_000);
	for (;;) {
		// Segments are written to a temporary file and renamed once complete.
		if (await fs.promises.stat(first).catch(() => null)) break;
		if (job.state !== 'downloading' || Date.now() > until) return null;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	try {
		const { stdout } = await run(
			options.ffprobe ?? 'ffprobe',
			['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', first],
			{ timeout: 10_000 }
		);
		const seconds = Number(stdout.trim());
		return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
	} catch {
		return null;
	}
}

/**
 * Runs ffmpeg for a title as a job like a catch-up download's: the same stream routes serve its
 * playlist and segments, and it holds the provider account's connection while it runs.
 */
export async function startTranscode(
	args: string[],
	dir: string,
	account: string,
	ffmpeg = 'ffmpeg'
): Promise<CatchupJob> {
	await fs.promises.mkdir(dir, { recursive: true });
	const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
	try {
		await new Promise((resolve, reject) => {
			child.once('spawn', resolve);
			child.once('error', reject);
		});
	} catch (error) {
		await fs.promises.rm(dir, { recursive: true, force: true });
		throw new Error(`ffmpeg could not be started: ${(error as Error).message}`, { cause: error });
	}
	let stderr = '';
	child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk).slice(-2000)));
	let stopped = false;
	const job: CatchupJob = {
		dir,
		account,
		received: 0,
		total: null,
		state: 'downloading',
		finished: new Promise<void>((resolve) => {
			child.on('close', async (code: number | null) => {
				if (!stopped) {
					job.state = code === 0 ? 'done' : 'failed';
					if (code !== 0) {
						// The provider URL holds the login: keep it out of the log.
						const message = stderr.split(args[args.indexOf('-i') + 1]).join('<url>');
						console.warn(
							`IPTV transcode ended with ffmpeg exit code ${code}`,
							message.trim().slice(-500)
						);
						const playlist = path.join(dir, 'index.m3u8');
						const text = await fs.promises.readFile(playlist, 'utf8').catch(() => null);
						if (text !== null && !text.includes('#EXT-X-ENDLIST')) {
							await fs.promises.appendFile(playlist, '#EXT-X-ENDLIST\n').catch(() => {});
						}
					}
				}
				resolve();
			});
		}),
		discard: async () => {
			stopped = true;
			child.kill('SIGKILL');
			untrack(job);
			await job.finished;
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	};
	track(job);
	return job;
}
