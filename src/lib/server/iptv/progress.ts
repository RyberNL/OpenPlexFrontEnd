import { and, desc, eq, gt, inArray } from 'drizzle-orm';
import type { MediaItem } from '#lib/plex-types.js';
import type { DB } from '../db';
import { iptvProgress } from '../db/schema';

/** Positions this close to the start (or 5% of the title, if less) aren't worth resuming from. */
const MIN_RESUME = 60_000;
/** Share of a title after which it counts as watched (as Plex does without credits markers). */
export const WATCHED_AT = 0.9;

type Row = typeof iptvProgress.$inferSelect;

/** Whether an id is a playable IPTV title (movie or episode) that keeps progress. */
export function keepsProgress(itemId: string) {
	return /^iptv-(m\d+|e\d+-\d+)$/.test(itemId);
}

/**
 * Records where a user is in a title. Past `watchedAt` the title becomes watched (counted once per
 * playback: `finished` says it already was) and the position is cleared, as Plex does.
 */
export function recordProgress(
	db: DB,
	userId: string,
	itemId: string,
	report: { time: number; duration?: number; watchedAt: number | null; finished: boolean },
	now = Date.now()
) {
	if (!keepsProgress(itemId)) return { finished: report.finished };
	const done = report.watchedAt !== null && report.time >= report.watchedAt;
	// Short titles (an episode, a clip) resume after less than a minute.
	const minimum = report.duration ? Math.min(MIN_RESUME, report.duration * 0.05) : MIN_RESUME;
	const offset = done || report.time < minimum ? 0 : Math.round(report.time);
	const current = db
		.select()
		.from(iptvProgress)
		.where(and(eq(iptvProgress.userId, userId), eq(iptvProgress.itemId, itemId)))
		.get();
	const newlyFinished = done && !report.finished;
	const values = {
		userId,
		itemId,
		offset,
		duration: report.duration ? Math.round(report.duration) : (current?.duration ?? null),
		watched: (current?.watched ?? false) || done,
		viewCount: (current?.viewCount ?? 0) + (newlyFinished ? 1 : 0),
		updatedAt: now
	};
	db.insert(iptvProgress)
		.values(values)
		.onConflictDoUpdate({ target: [iptvProgress.userId, iptvProgress.itemId], set: values })
		.run();
	return { finished: report.finished || done };
}

/** Marks titles watched (or not), clearing their positions. */
export function setIptvWatched(
	db: DB,
	userId: string,
	itemIds: string[],
	watched: boolean,
	now = Date.now()
) {
	for (const itemId of itemIds.filter(keepsProgress)) {
		const current = db
			.select()
			.from(iptvProgress)
			.where(and(eq(iptvProgress.userId, userId), eq(iptvProgress.itemId, itemId)))
			.get();
		const values = {
			userId,
			itemId,
			offset: 0,
			duration: current?.duration ?? null,
			watched,
			viewCount: watched ? Math.max(1, current?.viewCount ?? 0) : 0,
			updatedAt: now
		};
		db.insert(iptvProgress)
			.values(values)
			.onConflictDoUpdate({ target: [iptvProgress.userId, iptvProgress.itemId], set: values })
			.run();
	}
}

/** The user's progress for these titles, by item id. */
export function progressOf(db: DB, userId: string, itemIds: string[]) {
	const ids = [...new Set(itemIds.filter(keepsProgress))];
	const rows = new Map<string, Row>();
	// SQLite limits bound parameters; chunk large lists (a whole library page is ≤ 200).
	for (let i = 0; i < ids.length; i += 500) {
		const chunk = ids.slice(i, i + 500);
		for (const row of db
			.select()
			.from(iptvProgress)
			.where(and(eq(iptvProgress.userId, userId), inArray(iptvProgress.itemId, chunk)))
			.all()) {
			rows.set(row.itemId, row);
		}
	}
	return rows;
}

/** The ids of all titles the user has watched. */
export function watchedIds(db: DB, userId: string) {
	return new Set(
		db
			.select({ itemId: iptvProgress.itemId })
			.from(iptvProgress)
			.where(and(eq(iptvProgress.userId, userId), eq(iptvProgress.watched, true)))
			.all()
			.map((r) => r.itemId)
	);
}

/** Items with the user's watch state and resume position. */
export function withProgress<T extends MediaItem>(db: DB, userId: string, items: T[]): T[] {
	const rows = progressOf(
		db,
		userId,
		items.map((i) => i.id)
	);
	return items.map((item) => {
		const row = rows.get(item.id);
		if (!row) return item;
		return {
			...item,
			watched: row.watched,
			viewCount: row.viewCount,
			viewOffset: row.offset || undefined,
			// In seconds, like Plex's.
			lastViewedAt: Math.floor(row.updatedAt / 1000)
		};
	});
}

/**
 * A season or show with how many of its episodes the user watched (and watched if all are). The
 * episodes are the season's or the whole show's.
 */
export function withEpisodeCounts<T extends MediaItem>(
	db: DB,
	userId: string,
	item: T,
	episodes: MediaItem[]
): T {
	if (!episodes.length) return item;
	const rows = progressOf(
		db,
		userId,
		episodes.map((e) => e.id)
	);
	const viewed = episodes.filter((e) => rows.get(e.id)?.watched).length;
	return {
		...item,
		leafCount: episodes.length,
		viewedLeafCount: viewed,
		watched: viewed === episodes.length
	};
}

/** Titles the user is in the middle of, most recent first. */
export function inProgress(db: DB, userId: string, limit = 20) {
	return db
		.select()
		.from(iptvProgress)
		.where(and(eq(iptvProgress.userId, userId), gt(iptvProgress.offset, 0)))
		.orderBy(desc(iptvProgress.updatedAt))
		.limit(limit)
		.all();
}
