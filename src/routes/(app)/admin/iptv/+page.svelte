<script lang="ts">
	import { enhance } from '$app/forms';
	import { resolve } from '$app/paths';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	let filter = $state('');
	const shown = (name: string) => !filter || name.toLowerCase().includes(filter.toLowerCase());
</script>

<svelte:head>
	<title>IPTV · Admin · OpenPlexFrontEnd</title>
</svelte:head>

<div class="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6">
	<a href={resolve('/(app)/admin/users')} class="btn-link self-start text-sm">← Users</a>
	<div>
		<h1 class="text-2xl font-bold">IPTV movies and series</h1>
		<p class="mt-1 text-muted">
			Choose which of the IPTV provider's categories appear as the <b>IPTV Films</b> and
			<b>IPTV Series</b> libraries, for everyone.
		</p>
	</div>

	{#if !data.available}
		<p class="card p-4" data-testid="iptv-unavailable">
			No IPTV provider is set up. It is read from Threadfin's configuration: see “Watch again” in
			the operations guide.
		</p>
	{:else}
		{#if !data.reachable}
			<p class="card p-4 text-danger" role="alert">
				The IPTV provider could not be reached; try again later.
			</p>
		{/if}
		<form method="POST" action="?/save" use:enhance class="flex flex-col gap-6">
			<div class="field">
				<label for="category-filter">Find categories</label>
				<input
					id="category-filter"
					class="input"
					type="search"
					placeholder="e.g. NL or Netflix"
					bind:value={filter}
				/>
			</div>

			{#each [{ kind: 'movie' as const, title: 'Movies', groups: data.movie }, { kind: 'series' as const, title: 'Series', groups: data.series }] as catalogue (catalogue.kind)}
				<fieldset class="flex flex-col gap-3">
					<legend class="text-lg font-semibold">
						{catalogue.title}
						<span class="text-sm font-normal text-muted"
							>· {data.selected[catalogue.kind].length} chosen</span
						>
					</legend>
					{#each catalogue.groups as group (group.tag)}
						{@const visible = group.categories.filter((c) => shown(c.name))}
						{@const chosen = group.categories.filter((c) =>
							data.selected[catalogue.kind].includes(c.id)
						).length}
						<details
							class="card px-4 py-2"
							open={!!filter || chosen > 0}
							hidden={!visible.length}
							data-testid="iptv-group"
						>
							<summary class="flex min-h-11 cursor-pointer items-center font-semibold"
								>{group.tag}<span class="ml-2 text-sm font-normal text-muted"
									>{group.categories.length} categor{group.categories.length === 1
										? 'y'
										: 'ies'}{chosen ? ` · ${chosen} chosen` : ''}</span
								></summary
							>
							<ul class="grid gap-1 pb-2 sm:grid-cols-2">
								{#each group.categories as category (category.id)}
									<li hidden={!shown(category.name)}>
										<label class="flex min-h-11 items-center gap-3 rounded px-1 hover:bg-surface-2">
											<input
												type="checkbox"
												name={catalogue.kind}
												value={category.id}
												checked={data.selected[catalogue.kind].includes(category.id)}
												class="h-5 w-5 rounded border-border bg-bg text-accent"
											/>
											{category.name}
										</label>
									</li>
								{/each}
							</ul>
						</details>
					{/each}
				</fieldset>
			{/each}

			<div class="flex items-center gap-3">
				<button class="btn btn-primary">Save</button>
				{#if form?.saved}<p role="status" class="text-sm text-muted">Saved.</p>{/if}
			</div>
		</form>

		<section class="card flex flex-col gap-3 p-4" aria-labelledby="imdb-title">
			<h2 id="imdb-title" class="text-lg font-semibold">IMDb ratings</h2>
			<p class="text-sm text-muted">
				Plex titles get their IMDb rating from IMDb's daily ratings file. IPTV titles are matched to
				IMDb through <a class="underline" href="https://www.themoviedb.org/settings/api">TMDB</a>,
				which needs a free TMDB API key (the “API Read Access Token” or the “API Key”).
			</p>
			<p class="text-sm" data-testid="imdb-status">
				{data.imdb.ratingsSyncedAt
					? `Ratings updated ${new Date(data.imdb.ratingsSyncedAt).toLocaleString()}.`
					: 'Ratings not downloaded yet.'}
				{#if data.imdb.keySet}
					IPTV titles matched: {data.imdb.matched} of {data.imdb.total} looked up.
				{/if}
			</p>
			{#if data.imdb.error}
				<p class="text-sm text-danger" role="alert">Last run: {data.imdb.error}</p>
			{/if}
			<form method="POST" action="?/tmdb" use:enhance class="flex flex-wrap items-end gap-3">
				<div class="field min-w-0 flex-1">
					<label for="tmdb-key">TMDB API key</label>
					<input
						id="tmdb-key"
						name="key"
						type="password"
						autocomplete="off"
						class="input"
						placeholder={data.imdb.keySet ? 'A key is saved' : 'Paste the key'}
					/>
				</div>
				<button class="btn btn-primary">Save key</button>
				{#if data.imdb.keySet}
					<button class="btn btn-secondary" name="remove" value="1">Remove key</button>
				{/if}
			</form>
			{#if form?.tmdbError}<p class="text-sm text-danger" role="alert">{form.tmdbError}</p>{/if}
			{#if form?.tmdbSaved}
				<p role="status" class="text-sm text-muted">
					{form.tmdbSaved === 'saved'
						? 'Key saved. Matching titles runs in the background and can take a while.'
						: 'Key removed.'}
				</p>
			{/if}
		</section>
	{/if}
</div>
