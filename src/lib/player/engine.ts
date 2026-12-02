import type Hls from 'hls.js';

export type StreamInfo = {
	playbackId: string;
	src: string;
	kind: 'file' | 'hls';
	/** Item time (ms) at which the stream's time 0 lies. */
	streamOffset: number;
	/** Item time (ms) to start at. */
	startAt: number;
};

/**
 * Safari: AirPlay can hand a stream to the TV only when the browser plays it itself from a URL,
 * not through hls.js (Media Source), so HLS plays natively there.
 */
export function prefersNativeHls() {
	return typeof window !== 'undefined' && 'WebKitPlaybackTargetAvailabilityEvent' in window;
}

/**
 * Attaches a stream to a <video> element: direct file, hls.js (MSE) or native HLS (Safari).
 * Returns a detach function.
 */
export async function attachStream(
	video: HTMLVideoElement,
	stream: StreamInfo,
	onFatal: (message: string) => void,
	options: {
		/**
		 * hls.js found the stream's timestamps: `seconds` is the timestamp shown at stream time 0
		 * (video.currentTime 0). Not called for files or native HLS, which don't expose it.
		 */
		onTimestampStart?: (seconds: number) => void;
		/** How the stream is played: the file itself, hls.js (MSE) or the browser's own HLS. */
		onEngine?: (engine: 'file' | 'hls.js' | 'native') => void;
	} = {}
): Promise<() => void> {
	const startSeconds = Math.max(0, (stream.startAt - stream.streamOffset) / 1000);

	if (stream.kind === 'file') {
		options.onEngine?.('file');
		return attachNative(video, stream.src, startSeconds, onFatal);
	}

	const native = video.canPlayType('application/vnd.apple.mpegurl') !== '';
	if (native && prefersNativeHls()) {
		options.onEngine?.('native');
		return attachNative(video, stream.src, startSeconds, onFatal);
	}

	const { default: HlsClass } = await import('hls.js');
	if (HlsClass.isSupported()) {
		options.onEngine?.('hls.js');
		const hls: Hls = new HlsClass({
			startPosition: startSeconds,
			// Segments come from our relay with the session cookie.
			xhrSetup: (xhr) => {
				xhr.withCredentials = true;
			},
			maxBufferLength: 30,
			// Give up within ~10 s on a dead connection so the user sees "interrupted" + Retry
			// instead of a frozen picture.
			fragLoadPolicy: { default: LOAD_POLICY },
			playlistLoadPolicy: { default: LOAD_POLICY },
			manifestLoadPolicy: { default: LOAD_POLICY },
			// Closed captions in the video aren't offered as subtitles; skip their TextTracks.
			enableCEA708Captions: false
		});
		// A subtitle rendition's cues are kept in a hidden TextTrack, timed by hls.js against the
		// picture; the player draws them itself (SubtitleOverlay) with the chosen appearance.
		hls.subtitleDisplay = false;
		// The server only adds a subtitle rendition for the subtitle that is on: load it.
		hls.on(HlsClass.Events.SUBTITLE_TRACKS_UPDATED, (_event, data) => {
			if (data.subtitleTracks.length && hls.subtitleTrack === -1) hls.subtitleTrack = 0;
		});
		let timestampsFound = false;
		hls.on(HlsClass.Events.INIT_PTS_FOUND, (_event, data) => {
			// The first fragment sets the timeline: currentTime = PTS - initPTS.
			if (timestampsFound || data.id !== 'main') return;
			timestampsFound = true;
			options.onTimestampStart?.(data.initPTS / data.timescale);
		});
		hls.on(HlsClass.Events.ERROR, (_event, data) => {
			if (data.fatal) {
				onFatal(
					data.type === HlsClass.ErrorTypes.NETWORK_ERROR
						? 'The stream was interrupted.'
						: 'The stream could not be played.'
				);
			}
		});
		hls.loadSource(stream.src);
		hls.attachMedia(video);
		return () => {
			hls.destroy();
			// WebKit keeps the old MediaSource around unless the element is reset, which leaves a
			// re-attached stream stuck after a retry.
			video.removeAttribute('src');
			video.load();
		};
	}

	if (native) {
		options.onEngine?.('native');
		return attachNative(video, stream.src, startSeconds, onFatal);
	}

	onFatal('This browser cannot play video streams.');
	return () => {};
}

/** Plays a file or HLS stream with the browser's own player. */
function attachNative(
	video: HTMLVideoElement,
	src: string,
	startSeconds: number,
	onFatal: (message: string) => void
) {
	video.src = src;
	const seek = () => {
		if (startSeconds) video.currentTime = startSeconds;
	};
	const fail = () => {
		onFatal(
			video.error?.code === MediaError.MEDIA_ERR_NETWORK
				? 'The stream was interrupted.'
				: 'The stream could not be played.'
		);
	};
	video.addEventListener('loadedmetadata', seek, { once: true });
	video.addEventListener('error', fail);
	return () => {
		video.removeEventListener('loadedmetadata', seek);
		video.removeEventListener('error', fail);
		video.removeAttribute('src');
		video.load();
	};
}

const LOAD_POLICY = {
	maxTimeToFirstByteMs: 8_000,
	maxLoadTimeMs: 20_000,
	timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 },
	errorRetry: { maxNumRetry: 2, retryDelayMs: 1_000, maxRetryDelayMs: 3_000 }
};

export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3];
