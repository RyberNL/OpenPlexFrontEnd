import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testDb } from '../test-utils';
import { cached, cacheVersion, clearIptvMemory, prune, refresh, untilHour } from './cache';

beforeEach(() => clearIptvMemory());

describe('IPTV cache', () => {
	it('asks the provider once, then serves from memory and, after a restart, the database', async () => {
		const db = testDb();
		const fetch = vi.fn(async () => ['a', 'b']);
		expect((await cached(db, 'list:movie:1', fetch)).value).toEqual(['a', 'b']);
		expect((await cached(db, 'list:movie:1', fetch)).value).toEqual(['a', 'b']);
		clearIptvMemory();
		expect((await cached(db, 'list:movie:1', fetch)).value).toEqual(['a', 'b']);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('shares one provider request between callers', async () => {
		const db = testDb();
		let release!: () => void;
		const fetch = vi.fn(() => new Promise<string[]>((resolve) => (release = () => resolve(['x']))));
		const both = Promise.all([cached(db, 'k', fetch), cached(db, 'k', fetch)]);
		release();
		expect((await both).map((e) => e.value)).toEqual([['x'], ['x']]);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('serves an old copy at once and refreshes it in the background', async () => {
		const db = testDb();
		await cached(db, 'vod:1', async () => ({ v: 1 }));
		const before = cacheVersion();
		const fetch = vi.fn(async () => ({ v: 2 }));
		// maxAge -1: always too old.
		expect((await cached(db, 'vod:1', fetch, { maxAge: -1 })).value).toEqual({ v: 1 });
		await vi.waitFor(() => expect(cacheVersion()).toBeGreaterThan(before));
		expect((await cached(db, 'vod:1', fetch)).value).toEqual({ v: 2 });
	});

	it('keeps the old copy when a refresh fails or brings nothing usable', async () => {
		const db = testDb();
		await refresh(db, 'list:movie:1', async () => ['kept']);
		const failed = await refresh(db, 'list:movie:1', async () => {
			throw new Error('provider down');
		});
		expect(failed.value).toEqual(['kept']);
		const unusable = await refresh(
			db,
			'list:movie:1',
			async () => ({ user_info: { auth: 0 } }),
			Array.isArray
		);
		expect(unusable.value).toEqual(['kept']);
		await expect(refresh(db, 'new', async () => Promise.reject(new Error('x')))).rejects.toThrow();
	});

	it('drops old entries of a kind', async () => {
		const db = testDb();
		await refresh(db, 'vod:1', async () => 1);
		await refresh(db, 'list:movie:1', async () => [1]);
		prune(db, 'vod:', Date.now() + 1);
		clearIptvMemory();
		const fetch = vi.fn(async () => 2);
		expect((await cached(db, 'vod:1', fetch)).value).toBe(2);
		expect((await cached(db, 'list:movie:1', fetch)).value).toEqual([1]);
	});

	it('knows how long until the nightly refresh', () => {
		const at = (h: number, m = 0) => new Date(2026, 10, 3, h, m);
		expect(untilHour(4, at(3, 30))).toBe(30 * 60_000);
		expect(untilHour(4, at(4, 0))).toBe(24 * 3600_000);
		expect(untilHour(4, at(23))).toBe(5 * 3600_000);
	});
});

describe('IMDb jobs', () => {
	it('run again after a run that had nothing to do', async () => {
		const { runImdbJobs } = await import('./imdb-sync');
		const db = testDb();
		const { appSettings } = await import('../db/schema');
		// Ratings fresh and no TMDB key: nothing to do, the run ends at once.
		db.insert(appSettings)
			.values({ key: 'imdb.ratingsSyncedAt', value: String(Date.now()) })
			.run();
		const first = runImdbJobs(db);
		await first;
		const second = runImdbJobs(db);
		expect(second).not.toBe(first);
		await second;
	});
});
