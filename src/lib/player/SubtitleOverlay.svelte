<script lang="ts">
	import {
		feedTrack,
		ownTrack,
		clearCues,
		streamTrack,
		type FeedState,
		type Timeline
	} from './subtitle-track';

	export type SubtitleStyle = {
		size: 'small' | 'medium' | 'large' | 'xlarge';
		color: 'white' | 'yellow' | 'cyan';
		background: number;
		position: 'bottom' | 'raised';
	};

	let {
		video,
		source,
		style,
		raised = false,
		onstate
	}: {
		/** The video element whose TextTrack timing decides which cues show. */
		video: HTMLVideoElement;
		/**
		 * `stream`: the subtitle rendition inside the HLS stream. `url`: a subtitle file with cues
		 * in item time, placed on the stream with `timeline`; `growing` while the server converts.
		 */
		source: { kind: 'stream' } | { kind: 'url'; url: string; timeline: Timeline; growing: boolean };
		style: SubtitleStyle;
		/** Lift above the player controls while they are visible. */
		raised?: boolean;
		/** Progress of a `url` source, for File info's subtitle diagnostics. */
		onstate?: (state: FeedState) => void;
	} = $props();

	let track = $state<TextTrack | null>(null);
	let lines = $state<string[]>([]);

	$effect(() => {
		if (source.kind === 'stream') {
			return streamTrack(video, (t) => (track = t));
		}
		const own = ownTrack(video);
		const controller = new AbortController();
		feedTrack(source.url, own, source.timeline, {
			growing: source.growing,
			signal: controller.signal,
			onState: onstate
		});
		track = own;
		return () => {
			controller.abort();
			clearCues(own);
			own.mode = 'disabled';
		};
	});

	const stripTags = (text: string) =>
		text
			.replace(/<[^>]+>/g, '')
			.replace(/&amp;/g, '&')
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&nbsp;/g, ' ')
			.trim();

	/** The active cues, redrawn whenever the browser changes them (play, seek, new cues). */
	$effect(() => {
		const current = track;
		if (!current) {
			lines = [];
			return;
		}
		const update = () => {
			const active = [...(current.activeCues ?? [])] as VTTCue[];
			lines = active
				.sort((a, b) => a.startTime - b.startTime)
				.map((c) => stripTags(c.text))
				.filter(Boolean);
		};
		update();
		current.addEventListener('cuechange', update);
		return () => current.removeEventListener('cuechange', update);
	});

	const SIZES = {
		small: 'clamp(14px,2.4vw,22px)',
		medium: 'clamp(16px,3vw,30px)',
		large: 'clamp(20px,4vw,42px)',
		xlarge: 'clamp(24px,5.2vw,56px)'
	};
	const COLORS = { white: '#ffffff', yellow: '#ffe14d', cyan: '#7df9ff' };
</script>

<div
	class="pointer-events-none absolute inset-x-0 flex flex-col items-center gap-1 px-4 text-center transition-[bottom] duration-200"
	style:bottom={raised ? '7.5rem' : style.position === 'raised' ? '18%' : '6%'}
	aria-live="off"
	data-testid="subtitles"
>
	{#each lines as line, i (i + line)}
		<p
			class="max-w-[90%] rounded px-2 py-0.5 leading-snug whitespace-pre-line"
			style:font-size={SIZES[style.size]}
			style:color={COLORS[style.color]}
			style:background-color="rgb(0 0 0 / {style.background})"
			style:text-shadow="0 1px 3px rgb(0 0 0 / 0.9)"
			data-testid="subtitle-cue"
		>
			{line}
		</p>
	{/each}
</div>
