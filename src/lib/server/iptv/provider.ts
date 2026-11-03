import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { catchupChannels } from '../catchup/catalog';
import type { XtreamAccount } from '../catchup/threadfin';
import { api } from '../catchup/xtream';
import type { DB } from '../db';
import { appSettings } from '../db/schema';
import { cached, refresh } from './cache';

/** The provider's two on-demand catalogues. */
export type VodKind = 'movie' | 'series';

/**
 * The IPTV provider account, from Threadfin's channel mapping (the same login Live TV and
 * catch-up use). Null when Threadfin isn't mounted.
 */
export function providerAccount(): XtreamAccount | null {
	for (const channel of catchupChannels().values()) return channel.account;
	return null;
}

const SETTINGS_KEY = 'iptv.categories';
const selectionSchema = z.object({
	movie: z.array(z.string().regex(/^\d{1,9}$/)).default([]),
	series: z.array(z.string().regex(/^\d{1,9}$/)).default([])
});
export type CategorySelection = z.infer<typeof selectionSchema>;

/** The provider categories an admin chose to offer (none until chosen). */
export function selectedCategories(db: DB): CategorySelection {
	const row = db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).get();
	const parsed = row ? selectionSchema.safeParse(JSON.parse(row.value)) : null;
	return parsed?.success ? parsed.data : { movie: [], series: [] };
}

export function saveSelectedCategories(db: DB, selection: CategorySelection) {
	const value = JSON.stringify(selectionSchema.parse(selection));
	db.insert(appSettings)
		.values({ key: SETTINGS_KEY, value })
		.onConflictDoUpdate({ target: appSettings.key, set: { value } })
		.run();
}

export type Category = { id: string; name: string };

const categoriesSchema = z.array(
	z.looseObject({ category_id: z.coerce.string(), category_name: z.coerce.string() })
);

export const categoriesKey = (kind: VodKind) => `categories:${kind}`;

/** The provider's categories of one catalogue, fetched from the provider. */
export function fetchCategories(account: XtreamAccount, kind: VodKind) {
	const action = kind === 'movie' ? 'get_vod_categories' : 'get_series_categories';
	return api(account, { action });
}

function toCategories(value: unknown): Category[] {
	const parsed = categoriesSchema.safeParse(value);
	if (!parsed.success) return [];
	return parsed.data.map((c) => ({ id: c.category_id, name: decodeEntities(c.category_name) }));
}

/** Only a non-empty category list is worth keeping. */
export const isCategoryList = (value: unknown) => toCategories(value).length > 0;

/**
 * The provider's categories of one catalogue, as it names them (e.g. "NL ▎NETFLIX"): cached, so
 * library pages don't ask the provider each time. `fresh` asks the provider (the admin page).
 */
export async function cachedCategories(
	db: DB,
	account: XtreamAccount,
	kind: VodKind,
	fresh = false
): Promise<Category[]> {
	const fetch = () => fetchCategories(account, kind);
	const entry = fresh
		? await refresh(db, categoriesKey(kind), fetch, isCategoryList)
		: await cached(db, categoriesKey(kind), fetch, { usable: isCategoryList });
	return toCategories(entry.value);
}

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' '
};

/** Provider texts come HTML-escaped ("Parels &amp; zwijnen"). */
export function decodeEntities(text: string) {
	return text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, code: string) => {
		if (code[0] === '#') {
			const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
			return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
		}
		return ENTITIES[code.toLowerCase()] ?? match;
	});
}

/**
 * A title without the provider's language tag ("NL ▎ Pushpa 2 (2024)" → "Pushpa 2"), and the
 * year it names, if any.
 */
export function cleanTitle(name: string) {
	let title = decodeEntities(name)
		.trim()
		.replace(/^[A-Z]{2,6}\s*[▎|]\s*/u, '');
	let year: number | undefined;
	const match = /\s*(?:[([]\s*((?:19|20)\d\d)\s*[)\]]|-\s*((?:19|20)\d\d))\s*$/.exec(title);
	if (match && title.length > match[0].length) {
		year = Number(match[1] ?? match[2]);
		title = title.slice(0, match.index).trim();
	}
	return { title: title || name.trim(), year };
}
