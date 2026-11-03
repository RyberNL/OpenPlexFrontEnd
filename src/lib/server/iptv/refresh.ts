import type { DB } from '../db';
import { runImdbJobs } from './imdb-sync';
import { probeCopies } from './play';
import { prune, refresh, untilHour } from './cache';
import { fetchListing, isListing, listKey } from './catalog';
import {
	categoriesKey,
	fetchCategories,
	isCategoryList,
	providerAccount,
	selectedCategories,
	type VodKind
} from './provider';

/** Cached title details nobody looked at for this long are dropped. */
const DETAILS_KEPT = 30 * 24 * 3600_000;
/** Listings of categories no longer chosen are dropped after this long. */
const LISTINGS_KEPT = 3 * 24 * 3600_000;

/**
 * Refreshes the cached catalogue from the provider: the category lists, and the listings of the
 * chosen categories (one at a time, to go easy on the provider). `only`: just these categories
 * (newly chosen ones). Returns how many listings were refreshed.
 */
export async function refreshCatalogue(
	db: DB,
	only?: { movie: string[]; series: string[] }
): Promise<number> {
	const account = providerAccount();
	if (!account) return 0;
	const selection = only ?? selectedCategories(db);
	let count = 0;
	for (const kind of ['movie', 'series'] as VodKind[]) {
		if (!only) {
			await refresh(
				db,
				categoriesKey(kind),
				() => fetchCategories(account, kind),
				isCategoryList
			).catch((error) => console.warn(`IPTV ${kind} categories not refreshed:`, error.message));
		}
		for (const category of selection[kind]) {
			try {
				await refresh(
					db,
					listKey(kind, category),
					() => fetchListing(account, kind, category),
					isListing
				);
				count++;
			} catch (error) {
				console.warn(`IPTV ${kind} category ${category} not refreshed:`, (error as Error).message);
			}
		}
	}
	if (!only) {
		const now = Date.now();
		prune(db, 'vod:', now - DETAILS_KEPT);
		prune(db, 'series:', now - DETAILS_KEPT);
		prune(db, 'list:', now - LISTINGS_KEPT);
	}
	return count;
}

/** The hour (server time) the catalogue is refreshed every night. */
export const REFRESH_HOUR = 4;

/** Refreshes the catalogue every night, then matches new titles to IMDb. */
export function scheduleCatalogueRefresh(db: () => DB) {
	const run = async () => {
		const count = await refreshCatalogue(db()).catch((error) => {
			console.warn('IPTV catalogue refresh failed:', error);
			return 0;
		});
		if (count) console.log(`IPTV catalogue refreshed: ${count} categories`);
		await runImdbJobs(db());
		// Quality of titles offered more than once, while nobody watches (until 07:00 at most).
		const probed = await probeCopies(db(), Date.now() + untilHour(7)).catch(() => 0);
		if (probed) console.log(`IPTV titles probed for their quality: ${probed}`);
	};
	const next = () =>
		setTimeout(() => {
			void run().finally(next);
		}, untilHour(REFRESH_HOUR)).unref();
	next();
}
