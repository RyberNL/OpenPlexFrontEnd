/**
 * Subtitle cues for the player, always kept in a hidden TextTrack of the <video> element, so the
 * browser times them against the picture (cuechange, activeCues) and SubtitleOverlay only draws
 * what is active. Two sources:
 *
 * - a rendition inside the HLS stream: hls.js (or Safari) adds the TextTrack and puts each cue on
 *   the video timeline itself, from the WebVTT segments' X-TIMESTAMP-MAP (`streamTrack`);
 * - a subtitle URL (sidecar file, PMS's growing ASS file, IPTV's WebVTT) with cues in item time:
 *   they go into the player's own TextTrack, converted once with `itemStart` (`feedTrack`).
 */
import { parseSubtitles, settledPart, type Cue } from './subtitles';

const OWN_LABEL = 'player-subtitles';

/**
 * Where the stream lies in the item: the item time (seconds) shown at video.currentTime 0. Cue
 * times (item time) become stream time by subtracting it; nothing else adds or subtracts offsets.
 */
export type Timeline = { itemStart: number };

export const toStreamTime = (timeline: Timeline, itemSeconds: number) =>
	itemSeconds - timeline.itemStart;

/** The player's own hidden TextTrack on `video`, empty (TextTracks can't be removed, so reused). */
export function ownTrack(video: HTMLVideoElement): TextTrack {
	const track =
		[...video.textTracks].find((t) => t.label === OWN_LABEL) ??
		video.addTextTrack('subtitles', OWN_LABEL);
	track.mode = 'hidden';
	clearCues(track);
	return track;
}

export function clearCues(track: TextTrack) {
	for (const cue of [...(track.cues ?? [])]) track.removeCue(cue);
}

/**
 * Calls `onTrack` with the subtitle TextTrack of the HLS stream on `video` (hls.js or native),
 * kept hidden: timed by the browser, drawn by the player. Null until the stream has one.
 */
export function streamTrack(video: HTMLVideoElement, onTrack: (track: TextTrack | null) => void) {
	const pick = () => {
		const tracks = [...video.textTracks].filter(
			(t) => t.kind === 'subtitles' && t.label !== OWN_LABEL
		);
		// hls.js turns the selected rendition on (hidden); Safari may leave it off or show it.
		const track = tracks.find((t) => t.mode !== 'disabled') ?? tracks[0] ?? null;
		if (track && track.mode !== 'hidden') track.mode = 'hidden';
		onTrack(track);
	};
	pick();
	video.textTracks.addEventListener('addtrack', pick);
	video.textTracks.addEventListener('change', pick);
	return () => {
		video.textTracks.removeEventListener('addtrack', pick);
		video.textTracks.removeEventListener('change', pick);
	};
}

export type FeedState = {
	/** Fetching, waiting for the server (still converting), or complete (a whole file). */
	status: 'loading' | 'waiting' | 'following' | 'complete';
	cues: number;
	/** Item time (seconds) at which the last cue received so far ends. */
	lastEnd: number | null;
};

/**
 * Fills `track` from a subtitle URL until `signal` aborts. A sidecar file (`growing` false) is read
 * once. A subtitle the server is still converting (PMS's ASS for HLS, IPTV's WebVTT) arrives on
 * a response that stays open and grows as the stream is converted; when it ends, it is fetched
 * again shortly (only new cues are added). Refused (PMS: transcode not started yet): retried soon.
 */
export function feedTrack(
	url: string,
	track: TextTrack,
	timeline: Timeline,
	options: { growing: boolean; signal: AbortSignal; onState?: (state: FeedState) => void }
) {
	const { signal } = options;
	const seen = new Set<string>();
	let lastEnd: number | null = null;
	const report = (status: FeedState['status']) =>
		options.onState?.({ status, cues: seen.size, lastEnd });

	const add = (cues: Cue[]) => {
		for (const cue of cues) {
			const key = `${cue.start}|${cue.end}|${cue.text}`;
			if (seen.has(key)) continue;
			seen.add(key);
			lastEnd = Math.max(lastEnd ?? 0, cue.end);
			const start = toStreamTime(timeline, cue.start);
			const end = toStreamTime(timeline, cue.end);
			if (end <= 0) continue;
			track.addCue(new VTTCue(Math.max(0, start), end, cue.text));
		}
	};

	const wait = (ms: number) =>
		new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
		});

	(async () => {
		while (!signal.aborted) {
			report('loading');
			const response = await fetch(url, { signal }).catch(() => null);
			if (!response?.ok || !response.body) {
				report('waiting');
				await wait(1_000);
				continue;
			}
			report('following');
			const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
			let text = '';
			let complete = false;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						complete = true;
						break;
					}
					text += value;
					// Only what can't change any more: the end may be cut off mid-cue.
					add(parseSubtitles(settledPart(text)));
					report('following');
				}
			} catch {
				// Connection dropped: what arrived is kept; fetched again below.
			}
			if (complete) add(parseSubtitles(text));
			if (!options.growing && complete) {
				report('complete');
				return;
			}
			report('waiting');
			await wait(1_000);
		}
	})().catch(() => {
		// Aborted: the stream or the subtitle changed.
	});
}

/**
 * Follows an ASS/SSA subtitle URL until `signal` aborts, for renderers that need the whole script
 * (JASSUB): `onScript` receives the script so far, the events of every response merged (a new
 * response may start elsewhere, e.g. after the server restarted its conversion at a seek). Same
 * fetching as `feedTrack`.
 */
export function followScript(
	url: string,
	options: { growing: boolean; signal: AbortSignal },
	onScript: (script: string) => void
) {
	const { signal } = options;
	let header = '';
	const events: string[] = [];
	const seen = new Set<string>();
	const merge = (text: string) => {
		const settled = settledPart(text).replace(/\r/g, '');
		const lines = settled.split('\n');
		const first = lines.findIndex((l) => /^(Dialogue|Comment):/.test(l));
		if (!header) header = (first < 0 ? lines : lines.slice(0, first)).join('\n');
		let added = false;
		for (const line of first < 0 ? [] : lines.slice(first)) {
			if (!/^Dialogue:/.test(line) || seen.has(line)) continue;
			seen.add(line);
			events.push(line);
			added = true;
		}
		// Only once the header is complete (the first event has arrived) is the script usable.
		if (added) onScript(`${header}\n${events.join('\n')}\n`);
	};
	const wait = (ms: number) =>
		new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
		});
	(async () => {
		while (!signal.aborted) {
			const response = await fetch(url, { signal }).catch(() => null);
			if (!response?.ok || !response.body) {
				await wait(1_000);
				continue;
			}
			const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
			let text = '';
			let complete = false;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						complete = true;
						break;
					}
					text += value;
					merge(text);
				}
			} catch {
				// Connection dropped; fetched again below.
			}
			if (complete) merge(text + '\n');
			if (!options.growing && complete) return;
			await wait(1_000);
		}
	})().catch(() => {
		// Aborted.
	});
}
