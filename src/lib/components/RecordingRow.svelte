<script lang="ts">
	import { resolve } from '$app/paths';
	import type { Recording } from '#lib/plex-types.js';
	import Icon from './Icon.svelte';

	let {
		recording,
		withDate = false
	}: {
		/** With its channel, the channel's logo and name show (lists across channels). */
		recording: Recording;
		/** Show the day too (lists across days). */
		withDate?: boolean;
	} = $props();

	const time = (ms: number) =>
		new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const day = (ms: number) =>
		new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
	const channel = $derived(recording.channel);
	const minutes = $derived(Math.round((recording.endsAt - recording.beginsAt) / 60_000));
	const when = $derived(
		[
			channel?.title,
			withDate ? day(recording.beginsAt) : null,
			`${time(recording.beginsAt)}–${time(recording.endsAt)}`,
			`${minutes} min`
		]
			.filter(Boolean)
			.join(' · ')
	);
</script>

<a
	href={resolve('/watch/catchup/[recording]', { recording: recording.id })}
	class="group flex min-h-14 items-start gap-3 rounded-lg p-3 hover:bg-surface-2"
	data-testid="recording"
>
	{#if channel}
		<span class="flex h-10 w-14 shrink-0 items-center justify-center rounded bg-surface p-1">
			{#if channel.logo}
				<img src={channel.logo} alt="" class="max-h-full max-w-full object-contain" />
			{:else}
				<span class="text-xs font-semibold text-muted">{channel.number}</span>
			{/if}
		</span>
	{:else}
		<span class="w-12 shrink-0 pt-0.5 text-sm text-muted tabular-nums"
			>{time(recording.beginsAt)}</span
		>
	{/if}
	<span class="min-w-0 flex-1">
		<span class="line-clamp-2 font-semibold">{recording.title}</span>
		<span class="block text-sm text-muted" data-testid="recording-when">{when}</span>
		{#if recording.summary}
			<!-- line-clamp sets its own display: no `block` here, or nothing is clamped. -->
			<span class="mt-1 line-clamp-2 text-sm text-muted" data-testid="recording-summary"
				>{recording.summary}</span
			>
		{/if}
	</span>
	<span
		class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-text group-hover:bg-accent group-hover:text-on-accent"
		aria-hidden="true"><Icon name="play" size={18} /></span
	>
</a>
