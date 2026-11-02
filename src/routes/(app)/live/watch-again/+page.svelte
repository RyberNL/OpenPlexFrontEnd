<script lang="ts">
	import { resolve } from '$app/paths';
	import RecordingRow from '#lib/components/RecordingRow.svelte';
	import type { Recording } from '#lib/plex-types.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	/** The local calendar day of a time, as `YYYY-MM-DD`. */
	function dayKey(ms: number) {
		const d = new Date(ms);
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	}

	function dayLabel(key: string) {
		const today = dayKey(Date.now());
		const yesterday = dayKey(Date.now() - 86_400_000);
		if (key === today) return 'Today';
		if (key === yesterday) return 'Yesterday';
		const [y, m, d] = key.split('-').map(Number);
		return new Date(y, m - 1, d).toLocaleDateString([], {
			weekday: 'long',
			day: 'numeric',
			month: 'short'
		});
	}

	/** The channel's recordings by day, the most recent day first. */
	const days = $derived.by(() => {
		// Built anew on each change, never mutated afterwards.
		// eslint-disable-next-line svelte/prefer-svelte-reactivity
		const byDay = new Map<string, Recording[]>();
		for (const r of data.recordings) {
			const key = dayKey(r.beginsAt);
			byDay.set(key, [...(byDay.get(key) ?? []), r]);
		}
		return [...byDay].sort(([a], [b]) => b.localeCompare(a));
	});

	let picked = $state<string | null>(null);
	const day = $derived(days.find(([key]) => key === picked) ?? days[0]);
</script>

<svelte:head><title>Watch again · Live TV · OpenPlexFrontEnd</title></svelte:head>

<div class="flex flex-col gap-5 px-4 py-6 md:px-8">
	{#if !data.channels.length}
		<p class="text-muted" data-testid="no-recordings">
			No recorded programmes right now. Recordings appear once programmes have aired.
		</p>
	{:else}
		<nav aria-label="Channel" class="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
			<ul class="flex w-max gap-2 pb-1 md:w-auto md:flex-wrap">
				{#each data.channels as channel (channel.id)}
					<li>
						<!-- eslint-disable svelte/no-navigation-without-resolve -- href built with resolve() -->
						<a
							href="{resolve('/(app)/live/watch-again')}?channel={encodeURIComponent(channel.id)}"
							aria-current={channel.id === data.channel?.id ? 'page' : undefined}
							class="flex min-h-11 items-center gap-2 rounded-full bg-surface px-3 text-sm font-semibold text-muted hover:text-text aria-[current=page]:bg-accent aria-[current=page]:text-on-accent"
							data-testid="recording-channel"
							data-sveltekit-noscroll
							onclick={() => (picked = null)}
						>
							{#if channel.logo}
								<img src={channel.logo} alt="" class="h-6 w-8 object-contain" />
							{/if}
							<span class="whitespace-nowrap">{channel.title}</span>
						</a>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					</li>
				{/each}
			</ul>
		</nav>

		<div role="group" aria-label="Day" class="flex flex-wrap gap-1">
			{#each days as [key] (key)}
				<button
					aria-pressed={key === day?.[0]}
					class="min-h-11 rounded-full px-4 text-sm font-semibold text-muted hover:text-text aria-pressed:bg-surface-2 aria-pressed:text-text"
					onclick={() => (picked = key)}>{dayLabel(key)}</button
				>
			{/each}
		</div>

		{#if day}
			<ul class="flex flex-col" aria-label="Recordings of {dayLabel(day[0])}">
				{#each day[1] as recording (recording.id)}
					<li><RecordingRow {recording} /></li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>
