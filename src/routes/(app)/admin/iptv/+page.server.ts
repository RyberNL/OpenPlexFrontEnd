import { audit } from '#lib/server/audit.js';
import { clientInfo } from '#lib/server/auth/request.js';
import { db } from '#lib/server/db/index.js';
import {
	providerAccount,
	providerCategories,
	saveSelectedCategories,
	selectedCategories,
	type Category
} from '#lib/server/iptv/provider.js';
import { fail } from '@sveltejs/kit';
import { ratingsSyncedAt } from '#lib/server/imdb/ratings.js';
import { saveTmdbKey, TmdbAuthError, tmdbClient, tmdbKey } from '#lib/server/imdb/tmdb.js';
import { imdbJobError, matchStatus, runImdbJobs } from '#lib/server/iptv/imdb-sync.js';
import type { Actions, PageServerLoad } from './$types';

/** Groups categories by their language tag ("NL ▎NETFLIX" → NL), in the provider's order. */
function byLanguage(categories: Category[]) {
	const groups = new Map<string, Category[]>();
	for (const c of categories) {
		const tag = /^([A-Z]{2,6})\s*[▎|]/u.exec(c.name)?.[1] ?? 'Other';
		groups.set(tag, [...(groups.get(tag) ?? []), c]);
	}
	return [...groups].map(([tag, list]) => ({ tag, categories: list }));
}

/** The provider's movie and series categories, and which are offered. */
export const load: PageServerLoad = async () => {
	const account = providerAccount();
	if (!account) return { available: false as const };
	const [movie, series] = await Promise.all([
		providerCategories(account, 'movie').catch(() => null),
		providerCategories(account, 'series').catch(() => null)
	]);
	return {
		available: true as const,
		reachable: movie !== null && series !== null,
		movie: byLanguage(movie ?? []),
		series: byLanguage(series ?? []),
		selected: selectedCategories(db()),
		imdb: {
			keySet: tmdbKey(db()) !== null,
			ratingsSyncedAt: ratingsSyncedAt(db()) || null,
			...matchStatus(db()),
			error: imdbJobError()
		}
	};
};

export const actions: Actions = {
	save: async (event) => {
		const form = await event.request.formData();
		const pick = (name: string) =>
			[...new Set(form.getAll(name).map(String))].filter((id) => /^\d{1,9}$/.test(id));
		const selection = { movie: pick('movie'), series: pick('series') };
		saveSelectedCategories(db(), selection);
		audit(db(), {
			event: 'admin.iptv_categories_changed',
			actor: event.locals.user,
			ip: clientInfo(event).ip,
			detail: { movies: selection.movie.length, series: selection.series.length }
		});
		// Newly offered titles get their IMDb ratings looked up.
		void runImdbJobs(db());
		return { saved: true };
	},

	/** Saves (after TMDB accepts it) or removes the TMDB key used to find IMDb ratings. */
	tmdb: async (event) => {
		const form = await event.request.formData();
		if (form.get('remove') === '1') {
			saveTmdbKey(db(), null);
			audit(db(), {
				event: 'admin.tmdb_key_changed',
				actor: event.locals.user,
				ip: clientInfo(event).ip,
				detail: { removed: true }
			});
			return { tmdbSaved: 'removed' as const };
		}
		const key = String(form.get('key') ?? '').trim();
		if (!/^[\w.-]{20,400}$/.test(key))
			return fail(400, { tmdbError: 'That is not a TMDB API key.' });
		try {
			await tmdbClient(key, 0)('/configuration');
		} catch (e) {
			return fail(400, {
				tmdbError:
					e instanceof TmdbAuthError
						? 'TMDB does not accept this key.'
						: 'TMDB could not be reached; try again.'
			});
		}
		saveTmdbKey(db(), key);
		audit(db(), {
			event: 'admin.tmdb_key_changed',
			actor: event.locals.user,
			ip: clientInfo(event).ip
		});
		void runImdbJobs(db());
		return { tmdbSaved: 'saved' as const };
	}
};
