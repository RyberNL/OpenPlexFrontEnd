<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import CatchupPlayer from '#lib/player/CatchupPlayer.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	function back() {
		if (history.length > 1) history.back();
		else void goto(resolve('/(app)/live/watch-again'));
	}
</script>

<svelte:head>
	<title>{data.recording.title} · OpenPlexFrontEnd</title>
	<meta name="theme-color" content="#000000" />
</svelte:head>

{#key data.recording.id}
	<CatchupPlayer recording={data.recording} channel={data.channel} onBack={back} />
{/key}
