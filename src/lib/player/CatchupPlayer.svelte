<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import Icon from '#lib/components/Icon.svelte';
	import { formatTimestamp } from '#lib/media.js';
	import type { LiveChannel, Recording } from '#lib/plex-types.js';
	import { deviceId } from './device';
	import { cast } from './cast.svelte';
	import { attachStream, prefersNativeHls } from './engine';
	import {
		allowAutoPip,
		castSource,
		clearMediaControls,
		pipSupported as canPip,
		setMediaControls,
		showAirPlayPicker,
		pipFailureMessage,
		togglePip,
		watchAirPlay
	} from './remote';

	type CatchupInfo = {
		playbackId: string;
		src: string;
		kind: 'hls';
		streamOffset: 0;
		startAt: 0;
		/** Stream length in ms: the programme plus a few minutes for overruns. */
		duration: number;
	};

	let {
		recording,
		channel,
		onBack
	}: {
		recording: Recording;
		channel: LiveChannel | null;
		onBack: () => void;
	} = $props();

	let container: HTMLDivElement | undefined = $state();
	let video: HTMLVideoElement | undefined = $state();
	let info = $state<CatchupInfo | null>(null);
	let error = $state<{ message: string; busy: boolean } | null>(null);
	let loading = $state(true);
	let playing = $state(false);
	let muted = $state(false);
	let controlsVisible = $state(true);
	/** Seconds into the recording. */
	let time = $state(0);
	/** Seconds of the recording the video element can play (or seek to) so far. */
	let playable = $state(0);
	/** The video element's own duration, once the whole recording is known (finite). */
	let mediaDuration = $state(0);
	/** Share of the recording fetched from the provider (0–1), from the server. */
	let fetched = $state(0);
	let fetching = $state(true);
	/** Seconds being dragged to on the seek bar. */
	let scrubbing = $state<number | null>(null);

	let detach: (() => void) | undefined;
	let released = false;
	let reportTimer: ReturnType<typeof setInterval> | undefined;
	let statusTimer: ReturnType<typeof setInterval> | undefined;
	let hideTimer: ReturnType<typeof setTimeout> | undefined;

	const pipSupported = canPip();
	let pipNotice = $state<string | null>(null);
	let airplay = $state({ available: false, active: false });
	let castingHere = $state(false);

	/** Seconds the recording lasts: what the provider sends, or the planned length until known. */
	const total = $derived(mediaDuration || (info ? info.duration / 1000 : 0));
	/** Seconds the player can go to: what's on hand, as far as the server fetched it. */
	const reachable = $derived(
		castingHere ? (fetching ? fetched * total : total) : fetching ? playable : total
	);
	const position = $derived(scrubbing ?? (castingHere ? cast.time : time));

	const clockTime = (ms: number) =>
		new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const airedOn = $derived(
		`${new Date(recording.beginsAt).toLocaleDateString([], {
			weekday: 'short',
			day: 'numeric',
			month: 'short'
		})} · ${clockTime(recording.beginsAt)}–${clockTime(recording.endsAt)}`
	);

	async function pip() {
		if (!video || (await togglePip(video))) return;
		pipNotice = pipFailureMessage();
		setTimeout(() => (pipNotice = null), 8_000);
	}

	async function start() {
		loading = true;
		error = null;
		const response = await fetch('/api/catchup/play', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ recording: recording.id, deviceId: deviceId() })
		}).catch(() => null);
		if (!response?.ok) {
			const body = await response?.json().catch(() => null);
			error = {
				message: body?.message ?? 'The programme could not be played.',
				busy: body?.code === 'provider_busy'
			};
			loading = false;
			return;
		}
		info = await response.json();
		released = false;
		fetching = true;
		fetched = 0;
		clearInterval(reportTimer);
		reportTimer = setInterval(() => report(video?.paused ? 'paused' : 'playing'), 10_000);
		clearInterval(statusTimer);
		statusTimer = setInterval(updateStatus, 3_000);
		if (cast.device !== null) {
			await castRecording();
			return;
		}
		if (prefersNativeHls()) {
			// AirPlay hands the URL to the TV, which fetches the stream without the session cookie.
			const source = await castSource(info!.playbackId);
			if (source) info!.src = source.src;
		}
		await playHere();
	}

	/** After an error: the failed playback goes (freeing the provider) before a new one starts. */
	async function retry() {
		await release();
		await start();
	}

	async function playHere(at = 0) {
		await tick();
		detach = await attachStream(video!, { ...info!, startAt: at * 1000 }, (message) => {
			error = { message, busy: false };
		});
		await video!.play().catch(() => {
			// Autoplay may be blocked; the play button remains available.
		});
		loading = false;
	}

	/** How much of the recording the server has fetched; stops asking once it has all of it. */
	async function updateStatus() {
		if (!info || released) return;
		const response = await fetch(`/api/playback/${info.playbackId}`).catch(() => null);
		const status = response?.ok ? await response.json().catch(() => null) : null;
		if (!status) return;
		fetched = status.fetched;
		fetching = status.state === 'downloading';
		if (!fetching) clearInterval(statusTimer);
	}

	async function startCasting() {
		if (!(await cast.connect())) return;
		await castRecording();
	}

	async function castRecording() {
		if (!info) return;
		loading = true;
		const at = video?.currentTime ?? 0;
		detach?.();
		detach = undefined;
		const source = await castSource(info.playbackId);
		try {
			if (!source) throw new Error('No cast URL');
			await cast.load({
				...source,
				startAt: at,
				title: recording.title,
				subtitle: channel?.title
			});
			castingHere = true;
		} catch {
			cast.disconnect();
			await playHere(at);
			error = { message: 'The programme could not be played on the Chromecast.', busy: false };
			return;
		}
		loading = false;
	}

	$effect(() => {
		// The cast session ended: watch here again, from where the TV was.
		if (castingHere && cast.device === null) {
			castingHere = false;
			loading = true;
			void playHere(cast.time);
		}
	});

	$effect(() => {
		if (!video) return;
		allowAutoPip(video);
		return watchAirPlay(video, (state) => (airplay = state));
	});

	$effect(() => {
		setMediaControls({
			title: recording.title,
			artist: channel?.title ?? 'Watch again',
			play: () => (castingHere ? cast.paused && cast.playOrPause() : void video?.play()),
			pause: () => (castingHere ? !cast.paused && cast.playOrPause() : video?.pause())
		});
	});

	/** Keeps the playback (and its download) alive on the server. */
	function report(state: 'playing' | 'paused' | 'stopped', keepalive = false) {
		if (!info || released) return;
		const at = castingHere ? cast.time : (video?.currentTime ?? 0);
		void fetch(`/api/playback/${info.playbackId}/timeline`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ state, time: Math.round(at * 1000) }),
			keepalive
		}).catch(() => {});
	}

	/** Ends the playback: the server stops the download and deletes it. */
	async function release() {
		clearInterval(reportTimer);
		clearInterval(statusTimer);
		detach?.();
		detach = undefined;
		if (!info || released) return;
		released = true;
		await fetch(`/api/playback/${info.playbackId}`, { method: 'DELETE' }).catch(() => {});
	}

	function releaseOnUnload() {
		// The TV plays on; the server ends the playback once it stops fetching.
		if (!info || released || castingHere) return;
		report('stopped', true);
		released = true;
	}

	function updateTime() {
		if (!video) return;
		time = video.currentTime;
		const seekable = video.seekable;
		playable = seekable.length ? seekable.end(seekable.length - 1) : 0;
		mediaDuration = Number.isFinite(video.duration) ? video.duration : 0;
	}

	function seek(seconds: number) {
		const target = Math.max(0, Math.min(seconds, Math.max(0, reachable - 1)));
		if (castingHere) cast.seek(target);
		else if (video) {
			video.currentTime = target;
			updateTime();
		}
		reveal();
	}

	function togglePlay() {
		if (castingHere) cast.playOrPause();
		else if (video) {
			if (video.paused) void video.play();
			else video.pause();
		}
		reveal();
	}

	async function toggleFullscreen() {
		if (document.fullscreenElement) await document.exitFullscreen();
		else if (container?.requestFullscreen) await container.requestFullscreen().catch(() => {});
		else
			(
				video as HTMLVideoElement & { webkitEnterFullscreen?: () => void }
			)?.webkitEnterFullscreen?.();
		reveal();
	}

	function reveal() {
		controlsVisible = true;
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => {
			if (playing) controlsVisible = false;
		}, 3500);
	}

	function onKeydown(event: KeyboardEvent) {
		const target = event.target as HTMLElement;
		if (target.closest('input, select, textarea') && target.getAttribute('type') !== 'range')
			return;
		const handled = (action: () => void) => {
			event.preventDefault();
			action();
		};
		switch (event.key) {
			case ' ':
			case 'k':
				if (target.tagName === 'BUTTON' && event.key === ' ') return;
				return handled(togglePlay);
			case 'ArrowLeft':
				return handled(() => seek(position - 10));
			case 'ArrowRight':
				return handled(() => seek(position + 10));
			case 'm':
				return handled(() => video && (video.muted = !video.muted));
			case 'f':
				return handled(() => void toggleFullscreen());
		}
	}

	/** The seek bar: played, then fetched, then still to come. */
	const track = $derived.by(() => {
		const played = total ? (position / total) * 100 : 0;
		const ready = total ? Math.max(played, (reachable / total) * 100) : 0;
		return `linear-gradient(to right, var(--color-accent) 0 ${played}%, rgb(255 255 255 / 0.45) ${played}% ${ready}%, rgb(255 255 255 / 0.15) ${ready}% 100%)`;
	});

	onMount(() => {
		void cast.init();
		void start();
		reveal();
	});

	onDestroy(() => {
		clearTimeout(hideTimer);
		if (castingHere) cast.disconnect();
		clearMediaControls();
		void release();
	});
</script>

<svelte:window onkeydown={onKeydown} onpagehide={releaseOnUnload} />

<div
	bind:this={container}
	class="fixed inset-0 bg-black text-white select-none"
	role="application"
	aria-label="Player"
	data-testid="catchup-player"
	onpointermove={reveal}
>
	<video
		bind:this={video}
		class="h-full w-full object-contain"
		class:invisible={castingHere}
		playsinline
		bind:muted
		onplay={() => ((playing = true), report('playing'))}
		onpause={() => ((playing = false), report('paused'))}
		ontimeupdate={updateTime}
		onprogress={updateTime}
		ondurationchange={updateTime}
		onclick={togglePlay}
		data-testid="video"
	></video>

	{#if (castingHere || airplay.active) && !loading}
		<div
			class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center"
			data-testid="casting"
		>
			<Icon name={castingHere ? 'cast' : 'airplay'} size={48} class="text-white/70" />
			<p class="text-lg font-semibold">Playing on {castingHere ? cast.device : 'AirPlay'}</p>
		</div>
	{/if}

	{#if loading && !error}
		<div
			class="pointer-events-none absolute inset-0 flex items-center justify-center"
			role="status"
		>
			<span class="h-12 w-12 animate-spin rounded-full border-4 border-white/30 border-t-white"
			></span>
			<span class="sr-only">Loading</span>
		</div>
	{/if}

	{#if pipNotice}
		<p
			class="absolute top-24 left-1/2 z-20 w-max max-w-[90%] -translate-x-1/2 rounded-lg bg-black/85 px-4 py-2 text-center text-sm"
			role="status"
		>
			{pipNotice}
		</p>
	{/if}

	{#if error}
		<div class="absolute inset-0 flex items-center justify-center bg-black/85 p-6" role="alert">
			<div class="flex max-w-md flex-col items-center gap-4 text-center">
				<p class="text-lg font-semibold" data-testid="catchup-error">{error.message}</p>
				{#if error.busy}
					<p class="text-sm text-white/70">
						The IPTV subscription plays one stream at a time, and Live TV or another recording is
						using it. Try again once that has stopped.
					</p>
				{/if}
				<div class="flex gap-3">
					<button class="btn btn-primary" onclick={retry}>Try again</button>
					<button class="btn btn-secondary" onclick={onBack}>Back</button>
				</div>
			</div>
		</div>
	{/if}

	<div
		class="pointer-events-none absolute inset-0 flex flex-col justify-between transition-opacity duration-200"
		class:opacity-0={!controlsVisible}
		data-testid="controls"
	>
		<div
			class="player-bar-top pointer-events-auto flex items-center gap-3 bg-gradient-to-b from-black/80 to-transparent"
		>
			<button class="ctl" aria-label="Back" onclick={onBack}><Icon name="back" /></button>
			<div class="min-w-0 flex-1">
				<p class="truncate text-lg font-semibold" data-testid="catchup-title">{recording.title}</p>
				<p class="truncate text-sm text-white/80">
					{[channel?.title, airedOn].filter(Boolean).join(' · ')}
				</p>
			</div>
		</div>

		{#if info && !error}
			<div
				class="player-bar-bottom pointer-events-auto flex flex-col gap-2 bg-gradient-to-t from-black/90 to-transparent"
			>
				<div class="flex items-center gap-3 text-sm tabular-nums">
					<span data-testid="position">{formatTimestamp(position * 1000)}</span>
					<input
						type="range"
						class="seek h-11 min-w-0 flex-1 cursor-pointer"
						style:--track={track}
						aria-label="Seek"
						aria-valuetext="{formatTimestamp(position * 1000)} of {formatTimestamp(total * 1000)}"
						min="0"
						max={Math.max(1, Math.floor(total))}
						step="1"
						value={Math.floor(position)}
						oninput={(e) => {
							scrubbing = Math.min(Number(e.currentTarget.value), Math.max(0, reachable - 1));
							reveal();
						}}
						onchange={(e) => {
							scrubbing = null;
							seek(Number(e.currentTarget.value));
						}}
					/>
					<span data-testid="duration">{formatTimestamp(total * 1000)}</span>
				</div>
				{#if fetching}
					<p class="text-xs text-white/70" data-testid="fetching">
						Loading the recording · {Math.round(fetched * 100)}%
					</p>
				{/if}
				<div class="flex items-center gap-1">
					<button class="ctl" aria-label="Rewind 10 seconds" onclick={() => seek(position - 10)}
						>−10</button
					>
					<button class="ctl" aria-label={playing ? 'Pause' : 'Play'} onclick={togglePlay}>
						{#if castingHere ? !cast.paused : playing}
							<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"
								><path fill="currentColor" d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg
							>
						{:else}
							<Icon name="play" />
						{/if}
					</button>
					<button class="ctl" aria-label="Forward 10 seconds" onclick={() => seek(position + 10)}
						>+10</button
					>
					<button
						class="ctl px-2"
						aria-label={muted ? 'Unmute' : 'Mute'}
						onclick={() => (muted = !muted)}>{muted ? '🔇' : '🔊'}</button
					>
					<span class="flex-1"></span>
					{#if airplay.available && !castingHere}
						<button
							class="ctl"
							aria-label="AirPlay"
							onclick={() => video && showAirPlayPicker(video)}
							data-testid="airplay"><Icon name="airplay" /></button
						>
					{/if}
					{#if cast.available || castingHere}
						<button
							class="ctl"
							class:text-accent={castingHere}
							aria-label={castingHere ? 'Stop casting' : 'Cast'}
							onclick={() => (castingHere ? cast.disconnect() : void startCasting())}
							data-testid="cast"><Icon name="cast" /></button
						>
					{/if}
					{#if pipSupported && !castingHere}
						<button class="ctl" aria-label="Picture in picture" onclick={pip}
							><Icon name="pip" /></button
						>
					{/if}
					{#if !castingHere}
						<button class="ctl" aria-label="Full screen" onclick={toggleFullscreen}>⛶</button>
					{/if}
				</div>
			</div>
		{:else}
			<div></div>
		{/if}
	</div>
</div>

<style>
	.ctl {
		display: inline-flex;
		min-width: 44px;
		min-height: 44px;
		align-items: center;
		justify-content: center;
		border-radius: 9999px;
		font-weight: 600;
	}
	.ctl:hover {
		background: rgb(255 255 255 / 0.12);
	}
	.seek {
		appearance: none;
		background: transparent;
	}
	.seek::-webkit-slider-runnable-track {
		height: 4px;
		border-radius: 2px;
		background: var(--track);
	}
	.seek::-moz-range-track {
		height: 4px;
		border-radius: 2px;
		background: var(--track);
	}
	.seek::-webkit-slider-thumb {
		appearance: none;
		width: 14px;
		height: 14px;
		margin-top: -5px;
		border-radius: 9999px;
		background: white;
	}
	.seek::-moz-range-thumb {
		width: 14px;
		height: 14px;
		border: 0;
		border-radius: 9999px;
		background: white;
	}
</style>
