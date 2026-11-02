import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activeDownload, startDownload } from './download';
import { ProviderError } from './xtream';

const SEGMENTS = path.resolve('test/fixtures/media/hls');
const recording = Buffer.concat(
	[0, 1, 2, 3, 4].map((i) => fs.readFileSync(path.join(SEGMENTS, `0000${i}.ts`)))
);

let hasFfmpeg = true;
try {
	execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
	hasFfmpeg = false;
}

/** A provider sending the 30 s test recording; `/drop` cuts the first transfer off halfway. */
let server: http.Server;
let base = '';
const ranges: (string | undefined)[] = [];
let dropped = false;

beforeAll(async () => {
	server = http.createServer((req, res) => {
		if (req.url === '/refuse') {
			res.writeHead(403, { 'content-type': 'application/json' });
			return res.end('{"error":"max connections"}');
		}
		const range = req.headers.range;
		ranges.push(range);
		const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
		res.writeHead(range ? 206 : 200, {
			'content-type': 'video/mp2t',
			'content-length': String(recording.length - from),
			...(range
				? { 'content-range': `bytes ${from}-${recording.length - 1}/${recording.length}` }
				: {})
		});
		if (req.url === '/drop' && !dropped) {
			dropped = true;
			res.write(recording.subarray(0, recording.length / 2));
			setTimeout(() => res.destroy(), 50);
			return;
		}
		res.end(recording.subarray(from));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => server.close());

function tempDir() {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'catchup-test-')), 'job');
}

describe.skipIf(!hasFfmpeg)('startDownload', () => {
	it('cuts the recording into HLS segments, and discards them', async () => {
		const dir = tempDir();
		const job = await startDownload(`${base}/ok`, dir, 'acct');
		expect(activeDownload('acct')).toBe(job);
		await job.finished;
		expect(job.state).toBe('done');
		expect(job.received).toBe(recording.length);
		expect(activeDownload('acct')).toBeUndefined();
		const playlist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
		expect(playlist).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
		expect(playlist).toContain('#EXT-X-ENDLIST');
		expect(playlist.match(/^s\d{5}\.ts$/gm)).toHaveLength(5);
		await job.discard();
		expect(fs.existsSync(dir)).toBe(false);
	});

	it('resumes a dropped transfer where it broke off', async () => {
		const dir = tempDir();
		const job = await startDownload(`${base}/drop`, dir, 'acct');
		await job.finished;
		expect(job.state).toBe('done');
		expect(job.received).toBe(recording.length);
		// Resumed from what had arrived (bytes still in flight when the connection broke are lost).
		const resumedAt = Number(/^bytes=(\d+)-$/.exec(ranges.at(-1) ?? '')?.[1]);
		expect(resumedAt).toBeGreaterThan(0);
		expect(resumedAt).toBeLessThanOrEqual(recording.length / 2);
		const playlist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
		expect(playlist.match(/^s\d{5}\.ts$/gm)).toHaveLength(5);
		await job.discard();
	});

	it('fails when the provider refuses, leaving nothing behind', async () => {
		const dir = tempDir();
		await expect(startDownload(`${base}/refuse`, dir, 'acct')).rejects.toBeInstanceOf(
			ProviderError
		);
		expect(fs.existsSync(dir)).toBe(false);
	});

	it('fails when ffmpeg is missing', async () => {
		const dir = tempDir();
		await expect(startDownload(`${base}/ok`, dir, 'acct', 'no-such-ffmpeg')).rejects.toThrow(
			/ffmpeg could not be started/
		);
		expect(fs.existsSync(dir)).toBe(false);
	});
});
