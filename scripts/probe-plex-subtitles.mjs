#!/usr/bin/env node
/**
 * Measures how the real Plex Media Server times subtitles for an HLS session, the way the app
 * starts one (see streamQuery in src/lib/server/plex/decision.ts). Read-only towards the library;
 * it starts transcode sessions and stops them again.
 *
 *   PLEX_URL=http://pms:32400 PLEX_TOKEN=… node scripts/probe-plex-subtitles.mjs <ratingKey> [offsetSeconds] [--transcode] [--subtitles=auto|segmented|…] [--out=dir]
 *
 * The item's subtitle track must be selected in Plex (as the app does when you pick one).
 * Writes playlists, the first segment and subtitle snapshots to --out (default ./probe-out),
 * and prints a summary: the declared vs real start of the picture, and the cue timeline.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}`))?.split('=')[1] ?? null;
const positional = args.filter((a) => !a.startsWith('--'));
const [ratingKey, offsetArg = '600'] = positional;
const base = process.env.PLEX_URL?.replace(/\/$/, '');
const token = process.env.PLEX_TOKEN;
if (!ratingKey || !base || !token) {
	console.error(
		'Usage: PLEX_URL=… PLEX_TOKEN=… node scripts/probe-plex-subtitles.mjs <ratingKey> [offsetSeconds] [--transcode] [--subtitles=auto] [--out=dir]'
	);
	process.exit(2);
}
const offset = Number(offsetArg);
const transcode = args.includes('--transcode');
const subtitlesMode = flag('subtitles') ?? 'auto';
const out = path.resolve(flag('out') ?? 'probe-out');
fs.mkdirSync(out, { recursive: true });

const session = crypto.randomUUID();
const identity = {
	'X-Plex-Product': 'Plex Web',
	'X-Plex-Version': '0.1.0',
	'X-Plex-Client-Identifier': `plex-web-probe-${session.slice(0, 8)}`,
	'X-Plex-Platform': 'Web',
	'X-Plex-Device': 'Web',
	'X-Plex-Device-Name': 'Subtitle probe',
	'X-Plex-Provides': 'player',
	'X-Plex-Token': token,
	'X-Plex-Client-Profile-Extra': [
		'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac)',
		'add-transcode-target(type=subtitleProfile&context=streaming&protocol=hls&container=webvtt&subtitleCodec=webvtt)'
	].join('+')
};
const query = new URLSearchParams({
	path: `/library/metadata/${ratingKey}`,
	mediaIndex: '0',
	partIndex: '0',
	protocol: 'hls',
	directPlay: '0',
	directStream: transcode ? '0' : '1',
	directStreamAudio: '1',
	fastSeek: '1',
	copyts: '1',
	videoQuality: '100',
	...(transcode ? { maxVideoBitrate: '4000', videoResolution: '1280x720' } : {}),
	...(offset ? { offset: String(Math.floor(offset)) } : {}),
	subtitles: subtitlesMode,
	session,
	'X-Plex-Session-Identifier': session,
	location: 'lan'
});

const redact = (text) => text.replaceAll(token, '<token>');
const save = (name, body) => fs.writeFileSync(path.join(out, name), body);
async function get(url, accept = '*/*') {
	const full = new URL(url, `${base}/video/:/transcode/universal/`);
	const response = await fetch(full, { headers: { ...identity, Accept: accept } });
	return { response, url: full };
}

/** Seconds from a cue timestamp ("01:02:03.456", "02:03.456"). */
function seconds(ts) {
	const m = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/.exec(ts);
	return m
		? Number(m[1] ?? 0) * 3600 +
				Number(m[2]) * 60 +
				Number(m[3]) +
				Number(m[4].padEnd(3, '0')) / 1000
		: NaN;
}
function cueSummary(text) {
	const times = [...text.matchAll(/^\s*(\S+)\s+-->\s+(\S+)/gm)].map((m) => [
		seconds(m[1]),
		seconds(m[2])
	]);
	const header = text.split(/\r?\n\r?\n/)[0];
	return {
		bytes: text.length,
		cues: times.length,
		first: times[0] ?? null,
		last: times.at(-1) ?? null,
		header: header.length < 400 ? header : header.slice(0, 400) + '…',
		timestampMap: /X-TIMESTAMP-MAP[^\n]*/.exec(text)?.[0] ?? null
	};
}
function probe(file) {
	try {
		const format = execFileSync('ffprobe', [
			'-v',
			'error',
			'-show_entries',
			'format=start_time',
			'-of',
			'csv=p=0',
			file
		])
			.toString()
			.trim();
		const firstVideo = execFileSync('ffprobe', [
			'-v',
			'error',
			'-select_streams',
			'v:0',
			'-show_entries',
			'packet=pts_time,flags',
			'-read_intervals',
			'%+#3',
			'-of',
			'csv=p=0',
			file
		])
			.toString()
			.trim();
		return { formatStart: Number(format), firstVideoPackets: firstVideo.split('\n') };
	} catch (e) {
		return { error: String(e) };
	}
}

const report = { ratingKey, offset, transcode, subtitlesMode, plex: null };
try {
	// The item and its selected subtitle.
	const meta = await (
		await get(`${base}/library/metadata/${ratingKey}`, 'application/json')
	).response.json();
	const part = meta.MediaContainer.Metadata[0].Media[0].Part[0];
	const subs = (part.Stream ?? []).filter((s) => s.streamType === 3);
	report.subtitleTracks = subs.map((s) => ({
		id: s.id,
		codec: s.codec,
		language: s.languageCode,
		external: !!s.key,
		selected: !!s.selected
	}));
	if (!subs.some((s) => s.selected))
		console.warn('! No subtitle track is selected for this item; PMS will send none.');

	// Decision, as the app asks it.
	const decision = await (await get(`decision?${query}`, 'application/json')).response.json();
	save('decision.json', redact(JSON.stringify(decision, null, 2)));
	const dPart = decision.MediaContainer.Metadata?.[0]?.Media?.[0]?.Part?.[0];
	report.decision = {
		general: decision.MediaContainer.generalDecisionText,
		transcode: decision.MediaContainer.transcodeDecisionText,
		streams: (dPart?.Stream ?? []).map((s) => ({
			type: s.streamType,
			codec: s.codec,
			decision: s.decision,
			location: s.location,
			format: s.format
		}))
	};

	// Master and variant playlists.
	const master = await (await get(`start.m3u8?${query}`)).response.text();
	save('master.m3u8', redact(master));
	report.master = {
		subtitleRendition: /#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES[^\n]*/.exec(master)?.[0] ?? null
	};
	const variantUri = master
		.split('\n')
		.find((l) => l.trim() && !l.startsWith('#'))
		?.trim();
	const variantUrl = new URL(variantUri, `${base}/video/:/transcode/universal/`);
	const variant = await (await get(variantUrl.href)).response.text();
	save('variant.m3u8', redact(variant));

	// The segment the player would start in: declared start vs the picture's real first PTS.
	let declared = 0;
	let target = null;
	let index = 0;
	const lines = variant.split('\n');
	for (let i = 0; i < lines.length; i++) {
		const inf = /^#EXTINF:([\d.]+)/.exec(lines[i]);
		if (!inf) continue;
		const uri = lines
			.slice(i + 1)
			.find((l) => l.trim() && !l.startsWith('#'))
			.trim();
		const length = Number(inf[1]);
		if (declared + length > offset || target === null)
			target = { index, uri, declaredStart: declared, length };
		if (declared + length > offset) break;
		declared += length;
		index++;
	}
	report.variant = {
		segments: (variant.match(/#EXTINF/g) ?? []).length,
		targetDuration: /#EXT-X-TARGETDURATION:(\d+)/.exec(variant)?.[1],
		firstLines: variant.split('\n').slice(0, 8)
	};
	if (target) {
		const segUrl = new URL(target.uri, variantUrl);
		let segment;
		for (let tries = 0; tries < 30; tries++) {
			const { response } = await get(segUrl.href);
			if (response.ok) {
				segment = Buffer.from(await response.arrayBuffer());
				break;
			}
			await new Promise((r) => setTimeout(r, 1000));
		}
		if (segment) {
			const file = path.join(out, `segment-${target.index}.ts`);
			fs.writeFileSync(file, segment);
			report.segment = { ...target, uri: undefined, ...probe(file) };
		} else
			report.segment = { ...target, uri: undefined, error: 'segment not available within 30 s' };
	}

	// The separate subtitle stream (what the app follows). PMS keeps it open and sends it as it
	// converts, so it is read as a stream for up to --listen seconds, noting when each part arrives.
	const listen = Number(flag('listen') ?? 60) * 1000;
	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), listen);
	const arrivals = [];
	let text = '';
	let status = null;
	let contentType = null;
	let ended = 'listen limit';
	// Like a player: keep asking for the following segments, or PMS throttles the transcode (and
	// with it the subtitle conversion).
	const pulled = [];
	(async () => {
		if (!target) return;
		const uris = variant.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
		for (let i = target.index + 1; i < uris.length && !controller.signal.aborted; i++) {
			const r = await fetch(new URL(uris[i].trim(), variantUrl), {
				headers: identity,
				signal: controller.signal
			}).catch(() => null);
			if (!r?.ok) {
				await new Promise((res) => setTimeout(res, 1000));
				i--;
				continue;
			}
			await r.arrayBuffer().catch(() => {});
			pulled.push({ index: i, ms: Date.now() - started });
		}
	})();
	try {
		const full = new URL(`subtitles?${query}`, `${base}/video/:/transcode/universal/`);
		const response = await fetch(full, {
			headers: { ...identity, Accept: '*/*' },
			signal: controller.signal
		});
		status = response.status;
		contentType = response.headers.get('content-type');
		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) {
				ended = 'server ended response';
				break;
			}
			text += value;
			const s = cueSummary(text);
			arrivals.push({
				ms: Date.now() - started,
				bytes: text.length,
				cues: s.cues,
				lastCue: s.last
			});
		}
	} catch (e) {
		if (!controller.signal.aborted) ended = `error: ${e.cause?.code ?? e.message}`;
	} finally {
		clearTimeout(timer);
	}
	save('subtitles.txt', text);
	report.subtitles = {
		status,
		contentType,
		ended,
		listenedMs: Date.now() - started,
		...cueSummary(text),
		arrivals: arrivals.slice(0, 15),
		arrivalsTotal: arrivals.length,
		segmentsPulled: pulled.length,
		lastPulled: pulled.at(-1) ?? null
	};
} finally {
	await get(`stop?session=${session}`).catch(() => {});
	save('report.json', redact(JSON.stringify(report, null, 2)));
	console.log(redact(JSON.stringify(report, null, 2)));
	console.log(`\nFiles in ${out}`);
}
