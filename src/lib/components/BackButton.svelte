<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import Icon from './Icon.svelte';

	/** Where to go when there is no page to go back to (opened from a link or a new tab). */
	let { fallback }: { fallback: string } = $props();

	/** Whether this page was reached from another page of the app (not opened directly). */
	let fromApp = $state(false);
	afterNavigate(({ from }) => {
		fromApp = !!from;
	});

	function back() {
		if (fromApp && history.length > 1) history.back();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- callers pass resolve()d paths
		else void goto(fallback);
	}
</script>

<button
	type="button"
	class="absolute top-3 left-4 z-10 flex min-h-11 items-center gap-1.5 rounded-full bg-black/45 px-3 text-sm font-medium text-white backdrop-blur-sm hover:bg-black/65 md:left-8"
	onclick={back}
>
	<Icon name="back" size={18} />
	Back
</button>
