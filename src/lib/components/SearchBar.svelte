<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { searchDraft } from '#lib/search-draft.svelte.js';
	import Icon from './Icon.svelte';

	let {
		overlay = false
	}: {
		/**
		 * Phones: float over the top of the hero below it (whose artwork starts at the top of the
		 * page) instead of taking a strip of its own. Tablets and larger keep it in the flow.
		 */
		overlay?: boolean;
	} = $props();

	let query = $state('');
	const id = $props.id();

	// Back here (e.g. from the search page): the next keystroke opens search again.
	onMount(() => {
		searchDraft.pending = false;
	});

	/**
	 * Searches as the user types: the first keystroke opens the search page, which takes over the
	 * typing (see searchDraft) and shows results as they go on.
	 */
	function open() {
		searchDraft.text = query;
		if (searchDraft.pending) return;
		searchDraft.pending = true;
		const q = query.trim();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- path comes from resolve()
		void goto(`${resolve('/(app)/search')}${q ? `?q=${encodeURIComponent(q)}` : ''}`);
	}
</script>

<!-- Without JavaScript the form still opens the search page with the query. -->
<form
	role="search"
	method="GET"
	action={resolve('/(app)/search')}
	class={[
		'px-4 pt-3 md:px-8 md:pt-6',
		overlay && 'max-md:absolute max-md:inset-x-0 max-md:top-0 max-md:z-10'
	]}
	onsubmit={(event) => (event.preventDefault(), open())}
	data-testid="search-bar"
>
	<label for="{id}-q" class="sr-only">Search movies, shows, people and Live TV</label>
	<div class="relative">
		<span
			class={[
				'pointer-events-none absolute inset-y-0 left-4 z-10 flex items-center text-muted',
				overlay && 'max-md:text-white/80'
			]}
		>
			<Icon name="search" size={18} />
		</span>
		<input
			id="{id}-q"
			name="q"
			type="search"
			enterkeyhint="search"
			class={[
				'search-field',
				overlay &&
					'max-md:border-white/15 max-md:bg-black/45 max-md:backdrop-blur-md max-md:placeholder:text-white/75'
			]}
			placeholder="Search titles, people, TV"
			autocomplete="off"
			bind:value={query}
			oninput={open}
		/>
	</div>
</form>
