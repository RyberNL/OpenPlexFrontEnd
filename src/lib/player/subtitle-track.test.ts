import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feedTrack, followScript, toStreamTime } from './subtitle-track';

/** A cue as the browser's VTTCue keeps it. */
class FakeCue {
	constructor(
		public startTime: number,
		public endTime: number,
		public text: string
	) {}
}

function fakeTrack() {
	const cues: FakeCue[] = [];
	return {
		cues,
		addCue: (cue: FakeCue) => cues.push(cue),
		removeCue: (cue: FakeCue) => cues.splice(cues.indexOf(cue), 1)
	} as unknown as TextTrack & { cues: FakeCue[] };
}

/** A response whose body arrives in `chunks`, and stays open (never ends) when `open`. */
function streamed(chunks: string[], open = false) {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				if (!open) controller.close();
			}
		})
	);
}

const ASS_HEADER = `[Script Info]
ScriptType: v4.00+

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
// As PMS sends an embedded SRT for HLS with subtitles=auto (item times, measured on PMS 1.43).
const STOP = 'Dialogue: 0,0:09:59.56,0:10:00.39,Default,,0,0,0,,Stop!\n';
const HELP = "Dialogue: 0,0:10:02.60,0:10:04.18,Default,,0,0,0,,I know you're trying to help,\n";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	vi.stubGlobal('VTTCue', FakeCue);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('toStreamTime', () => {
	it('places item times on the stream that starts at a keyframe before the requested point', () => {
		// PMS stream from 10:00: the picture starts at the keyframe at 9:58.765 (PTS 608.765, base
		// 10), which hls.js shows at currentTime 600; so currentTime 0 is item time -1.235.
		const timeline = { itemStart: 608.765 - 600 - 10 };
		expect(toStreamTime(timeline, 599.56)).toBeCloseTo(600.795, 3);
	});
});

describe('feedTrack', () => {
	it('adds cues as a response that stays open grows, never a half-received one', async () => {
		const track = fakeTrack();
		const half = HELP.slice(0, 30);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => streamed([ASS_HEADER, STOP, half], true))
		);
		const controller = new AbortController();
		feedTrack('/subs', track, { itemStart: -1.235 }, { growing: true, signal: controller.signal });
		await vi.waitFor(() => expect(track.cues).toHaveLength(1));
		await flush();
		expect(track.cues.map((c) => [+c.startTime.toFixed(3), c.text])).toEqual([[600.795, 'Stop!']]);
		controller.abort();
	});

	it('fetches a growing subtitle again when the response ends, adding only new cues', async () => {
		const track = fakeTrack();
		// The first response ends (PMS closed it); the next one has more.
		const responses = [streamed([ASS_HEADER, STOP]), streamed([ASS_HEADER, STOP, HELP], true)];
		const fetchMock = vi.fn(async () => responses.shift() ?? streamed([], true));
		vi.stubGlobal('fetch', fetchMock);
		const controller = new AbortController();
		feedTrack('/subs', track, { itemStart: 0 }, { growing: true, signal: controller.signal });
		await vi.waitFor(() => expect(track.cues).toHaveLength(2), { timeout: 3_000 });
		expect(track.cues.map((c) => c.text)).toEqual(['Stop!', "I know you're trying to help,"]);
		controller.abort();
	});

	it('reads a sidecar file once', async () => {
		const track = fakeTrack();
		const fetchMock = vi.fn(async () =>
			streamed([
				'1\n00:00:01,000 --> 00:00:02,000\nHallo\n\n2\n00:00:03,000 --> 00:00:04,000\nDaar\n'
			])
		);
		vi.stubGlobal('fetch', fetchMock);
		const states: string[] = [];
		const controller = new AbortController();
		feedTrack(
			'/subs',
			track,
			{ itemStart: 0 },
			{
				growing: false,
				signal: controller.signal,
				onState: (s) => states.push(s.status)
			}
		);
		await vi.waitFor(() => expect(states.at(-1)).toBe('complete'));
		expect(track.cues.map((c) => c.text)).toEqual(['Hallo', 'Daar']);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		controller.abort();
	});

	it('retries soon while the server refuses (transcode not started yet)', async () => {
		const track = fakeTrack();
		const responses = [new Response('', { status: 503 }), streamed([ASS_HEADER, STOP], true)];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift() ?? streamed([], true))
		);
		const controller = new AbortController();
		feedTrack('/subs', track, { itemStart: 0 }, { growing: true, signal: controller.signal });
		await vi.waitFor(() => expect(track.cues).toHaveLength(1), { timeout: 2_500 });
		controller.abort();
	});

	it('drops cues that end before the stream starts', async () => {
		const track = fakeTrack();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => streamed([ASS_HEADER, STOP, HELP]))
		);
		const controller = new AbortController();
		feedTrack('/subs', track, { itemStart: 601 }, { growing: false, signal: controller.signal });
		await vi.waitFor(() => expect(track.cues).toHaveLength(1));
		expect(track.cues[0].text).toBe("I know you're trying to help,");
		expect(track.cues[0].startTime).toBeCloseTo(1.6, 3);
		controller.abort();
	});
});

describe('followScript', () => {
	it('merges the events of every response into one script', async () => {
		const later = 'Dialogue: 0,0:20:00.00,0:20:01.00,Default,,0,0,0,,Later\n';
		// After a seek PMS may convert from elsewhere: the next response has other events.
		const responses = [streamed([ASS_HEADER, STOP]), streamed([ASS_HEADER, later], true)];
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => responses.shift() ?? streamed([], true))
		);
		const scripts: string[] = [];
		const controller = new AbortController();
		followScript('/subs', { growing: true, signal: controller.signal }, (s) => scripts.push(s));
		await vi.waitFor(() => expect(scripts.at(-1)).toContain('Later'), { timeout: 3_000 });
		const script = scripts.at(-1)!;
		expect(script).toContain('[Events]');
		expect(script).toContain('Stop!');
		expect(script.match(/^Dialogue:/gm)).toHaveLength(2);
		controller.abort();
	});
});
