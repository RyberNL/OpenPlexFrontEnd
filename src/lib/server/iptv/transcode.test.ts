import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultSubtitle, versionOf } from './play';
import {
	parseProbe,
	planFor,
	probe,
	startTranscode,
	streamStart,
	transcodeArgs,
	type Probe
} from './transcode';

const film: Probe = {
	duration: 7_200_000,
	container: 'matroska',
	video: { index: 0, codec: 'h264', pixFmt: 'yuv420p', width: 1920, height: 800 },
	audio: [
		{ index: 1, codec: 'aac', channels: 6, language: 'eng', default: true },
		{ index: 2, codec: 'aac', channels: 2, language: 'dut', default: false }
	],
	subtitles: [
		{ index: 3, codec: 'subrip', language: 'eng', default: false, forced: false },
		{ index: 4, codec: 'subrip', language: 'dut', default: false, forced: false }
	]
};

describe('parseProbe', () => {
	it('keeps the picture, audio tracks and text subtitles', () => {
		const result = parseProbe({
			format: { duration: '30.0', format_name: 'matroska,webm' },
			streams: [
				{ index: 0, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
				{
					index: 1,
					codec_type: 'video',
					codec_name: 'h264',
					pix_fmt: 'yuv420p',
					width: 320,
					height: 180
				},
				{
					index: 2,
					codec_type: 'audio',
					codec_name: 'ac3',
					channels: 6,
					tags: { language: 'und' }
				},
				{
					index: 3,
					codec_type: 'subtitle',
					codec_name: 'subrip',
					tags: { language: 'dut' },
					disposition: { forced: 1 }
				},
				{ index: 4, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' }
			]
		});
		expect(result).toEqual({
			duration: 30_000,
			container: 'matroska',
			video: { index: 1, codec: 'h264', pixFmt: 'yuv420p', width: 320, height: 180 },
			audio: [
				{
					index: 2,
					codec: 'ac3',
					channels: 6,
					language: undefined,
					title: undefined,
					default: false
				}
			],
			subtitles: [
				{
					index: 3,
					codec: 'subrip',
					language: 'dut',
					title: undefined,
					default: false,
					forced: true
				}
			]
		});
	});
});

describe('planFor', () => {
	it('copies H.264 and stereo AAC as they are', () => {
		const plan = planFor(film, { quality: 'original', audio: 2, subtitle: 4, hardware: false });
		expect(plan).toEqual({
			video: { copy: true },
			audio: { index: 2, copy: true },
			subtitle: { index: 4 },
			reason: undefined
		});
	});

	it('converts surround and other audio to stereo AAC', () => {
		const plan = planFor(film, { quality: 'original', hardware: false });
		expect(plan.audio).toEqual({ index: 1, copy: false });
		expect(plan.reason).toBe('AAC audio is converted to AAC');
	});

	it('converts other video to H.264, in software no larger than 720p', () => {
		const xvid = { ...film, video: { index: 0, codec: 'mpeg4', width: 1920, height: 1080 } };
		expect(planFor(xvid, { quality: 'original', hardware: false }).video).toEqual({
			copy: false,
			height: 720,
			bitrate: 4000
		});
		expect(planFor(xvid, { quality: 'original', hardware: 'vbr' }).video).toEqual({
			copy: false,
			height: 1080,
			bitrate: 8000
		});
		expect(planFor(xvid, { quality: 'original', hardware: false }).reason).toMatch(
			/^MPEG4 video is converted to H.264/
		);
	});

	it('converts H.264 too when a lower quality is chosen', () => {
		const plan = planFor(film, { quality: '720p-4', hardware: 'vbr' });
		expect(plan.video).toEqual({ copy: false, height: 720, bitrate: 4000 });
	});

	it('shows no subtitle when turned off', () => {
		expect(
			planFor(film, { quality: 'original', subtitle: null, hardware: false }).subtitle
		).toBeNull();
	});
});

describe('defaultSubtitle', () => {
	it('picks Dutch subtitles for audio in another language, none for Dutch audio', () => {
		expect(defaultSubtitle(film, 1)).toBe(4);
		expect(defaultSubtitle(film, 2)).toBeNull();
	});

	it('prefers a forced subtitle', () => {
		const forced = {
			...film,
			subtitles: [...film.subtitles, { index: 5, codec: 'ass', default: false, forced: true }]
		};
		expect(defaultSubtitle(forced, 2)).toBe(5);
	});
});

describe('versionOf', () => {
	it('describes the file like a Plex version, with the chosen tracks selected', () => {
		const plan = planFor(film, { quality: 'original', audio: 2, subtitle: 4, hardware: false });
		const version = versionOf(film, plan, 7_200_000);
		const streams = version.parts[0].streams;
		expect(version).toMatchObject({
			id: 1,
			resolution: '720p',
			videoCodec: 'h264',
			audioCodec: 'aac'
		});
		expect(streams.filter((s) => s.selected).map((s) => [s.type, s.id])).toEqual([
			['video', 1],
			['audio', 3],
			['subtitle', 5]
		]);
		expect(streams.find((s) => s.id === 5)?.displayTitle).toBe('Dutch');
		expect(streams.find((s) => s.id === 2)?.displayTitle).toBe('English · AAC · 6 ch');
	});
});

describe('transcodeArgs', () => {
	const url = 'http://provider.example/movie/u/p/1.mkv';

	it('seeks the input, and writes subtitles with item times', () => {
		const plan = planFor(film, { quality: 'original', audio: 2, subtitle: 4, hardware: false });
		const args = transcodeArgs(url, plan, { offset: 600, dir: '/x', hardware: false }).join(' ');
		expect(args).toContain(
			'-ss 600.000 -copyts -start_at_zero -i http://provider.example/movie/u/p/1.mkv'
		);
		expect(args).toContain('-map 0:V:0? -map 0:2 -c:v copy -c:a copy -muxdelay 0 -f hls');
		expect(args).toContain('-map 0:4 -c:s webvtt -f webvtt');
		expect(args).toContain('-readrate 4');
	});

	it('encodes on the GPU when it can', () => {
		const xvid = { ...film, video: { index: 0, codec: 'mpeg4', height: 576 } };
		const plan = planFor(xvid, { quality: 'original', hardware: 'vbr' });
		const args = transcodeArgs(url, plan, { offset: 0, dir: '/x', hardware: 'vbr' }).join(' ');
		expect(args).toContain('-init_hw_device vaapi=va:/dev/dri/renderD128');
		expect(args).toContain('scale_vaapi=w=-2:h=576 -c:v h264_vaapi -b:v 4000k');
		// Drivers that only do constant quality get that.
		const cqp = transcodeArgs(url, plan, { offset: 0, dir: '/x', hardware: 'cqp' }).join(' ');
		expect(cqp).toContain('-c:v h264_vaapi -rc_mode CQP -qp 24');
		expect(args).not.toContain('-ss');
	});
});

let hasFfmpeg = true;
try {
	execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
	execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
} catch {
	hasFfmpeg = false;
}

describe.skipIf(!hasFfmpeg)('probe and transcode a provider file', () => {
	const files: Record<string, string> = {
		'1.mkv': path.resolve('test/fixtures/media/clip.mkv'),
		'2.mkv': path.resolve('test/fixtures/media/clip-mpeg4.mkv')
	};
	let server: http.Server;
	let url = '';

	beforeAll(async () => {
		// Like the provider: ranges supported, a useless content type.
		server = http.createServer((req, res) => {
			const name = (req.url ?? '').split('/').pop() ?? '';
			if (!files[name]) return res.writeHead(404).end();
			const data = fs.readFileSync(files[name]);
			const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
			const start = range ? Number(range[1]) : 0;
			const end = range?.[2] ? Number(range[2]) : data.length - 1;
			res.writeHead(range ? 206 : 200, {
				'content-type': 'text/plain',
				'accept-ranges': 'bytes',
				'content-length': String(end - start + 1),
				...(range ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {})
			});
			res.end(data.subarray(start, end + 1));
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		url = `http://127.0.0.1:${(server.address() as { port: number }).port}/movie/u/p/1.mkv`;
	});
	afterAll(() => server.close());

	it(
		'starts 10 s in and keeps subtitle cues at their item times',
		{ timeout: 60_000 },
		async () => {
			const info = await probe(url);
			expect(info.video?.codec).toBe('h264');
			expect(info.subtitles.map((s) => s.language)).toEqual(['dut']);
			const plan = planFor(info, {
				quality: 'original',
				subtitle: info.subtitles[0].index,
				hardware: false
			});
			const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-test-')), 'job');
			const job = await startTranscode(
				transcodeArgs(url, plan, { offset: 10, dir, hardware: false }),
				dir,
				'acct'
			);
			// Copied, the picture starts at the keyframe before 0:10 (the clip has one every 2 s).
			const start = await streamStart(job);
			expect(start).toBeGreaterThan(7_900);
			expect(start).toBeLessThan(8_200);
			await job.finished;
			expect(job.state).toBe('done');
			const playlist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
			expect(playlist).toContain('#EXT-X-ENDLIST');
			const total = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].reduce(
				(t, m) => t + Number(m[1]),
				0
			);
			expect(total).toBeGreaterThan(15);
			expect(total).toBeLessThan(25);
			const vtt = fs.readFileSync(path.join(dir, 'subs.vtt'), 'utf8');
			// "Third line" is at 0:10–0:14 in the file: still 0:10 here, not 0:00.
			expect(vtt).toMatch(/00:1[0-4]\.\d{3} --> 00:1[0-4]\.\d{3}\s+Third line/);
			await job.discard();
			expect(fs.existsSync(dir)).toBe(false);
		}
	);

	it('converts MPEG-4 video and AC-3 audio', { timeout: 60_000 }, async () => {
		const xvid = url.replace('1.mkv', '2.mkv');
		const info = await probe(xvid);
		const plan = planFor(info, { quality: 'original', hardware: false });
		expect(plan.video).toEqual({ copy: false, height: 180, bitrate: 4000 });
		const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-test-')), 'job');
		const job = await startTranscode(
			transcodeArgs(xvid, plan, { offset: 0, dir, hardware: false }),
			dir,
			'acct'
		);
		await job.finished;
		expect(job.state).toBe('done');
		const codecs = execFileSync(
			'ffprobe',
			[
				'-v',
				'error',
				'-show_entries',
				'stream=codec_name',
				'-of',
				'csv=p=0',
				path.join(dir, 's00000.ts')
			],
			{ encoding: 'utf8' }
		);
		// MPEG-TS lists each stream twice (in its program, and on its own).
		expect([...new Set(codecs.split('\n').filter(Boolean))].sort()).toEqual(['aac', 'h264']);
		await job.discard();
	});
});
