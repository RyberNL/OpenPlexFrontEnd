import { describe, expect, it } from 'vitest';
import type { MediaItem } from '#lib/plex-types.js';
import { insertUser, testDb } from '../test-utils';
import { baseItem } from './catalog';
import {
	inProgress,
	keepsProgress,
	recordProgress,
	setIptvWatched,
	watchedIds,
	withEpisodeCounts,
	withProgress
} from './progress';

const MIN = 60_000;
const movie = (id: string): MediaItem => baseItem({ id, type: 'movie', title: id });

function setup() {
	const db = testDb();
	const user = insertUser(db);
	return { db, userId: user.id };
}

describe('keepsProgress', () => {
	it('is for IPTV movies and episodes only', () => {
		expect(keepsProgress('iptv-m1')).toBe(true);
		expect(keepsProgress('iptv-e6-7')).toBe(true);
		expect(keepsProgress('iptv-s6')).toBe(false);
		expect(keepsProgress('1032-1793640600')).toBe(false);
		expect(keepsProgress('12345')).toBe(false);
	});
});

describe('recordProgress', () => {
	it('keeps where the user is, and resumes there', () => {
		const { db, userId } = setup();
		recordProgress(db, userId, 'iptv-m1', {
			time: 10 * MIN,
			duration: 100 * MIN,
			watchedAt: 90 * MIN,
			finished: false
		});
		const [item] = withProgress(db, userId, [movie('iptv-m1'), movie('iptv-m2')]);
		expect(item).toMatchObject({ viewOffset: 10 * MIN, watched: false, viewCount: 0 });
		expect(inProgress(db, userId).map((r) => r.itemId)).toEqual(['iptv-m1']);
	});

	it('ignores the first minute', () => {
		const { db, userId } = setup();
		recordProgress(db, userId, 'iptv-m1', {
			time: 30_000,
			duration: 100 * MIN,
			watchedAt: 90 * MIN,
			finished: false
		});
		expect(withProgress(db, userId, [movie('iptv-m1')])[0].viewOffset).toBeUndefined();
		expect(inProgress(db, userId)).toEqual([]);
	});

	it('marks the title watched past the threshold, once per playback, and clears the position', () => {
		const { db, userId } = setup();
		const state = recordProgress(db, userId, 'iptv-m1', {
			time: 91 * MIN,
			duration: 100 * MIN,
			watchedAt: 90 * MIN,
			finished: false
		});
		expect(state.finished).toBe(true);
		recordProgress(db, userId, 'iptv-m1', {
			time: 95 * MIN,
			watchedAt: 90 * MIN,
			finished: state.finished
		});
		const [item] = withProgress(db, userId, [movie('iptv-m1')]);
		expect(item).toMatchObject({ watched: true, viewCount: 1, viewOffset: undefined });
		expect(watchedIds(db, userId)).toEqual(new Set(['iptv-m1']));

		// Watching again keeps it watched, with a position to resume.
		recordProgress(db, userId, 'iptv-m1', { time: 20 * MIN, watchedAt: 90 * MIN, finished: false });
		expect(withProgress(db, userId, [movie('iptv-m1')])[0]).toMatchObject({
			watched: true,
			viewOffset: 20 * MIN
		});
		expect(inProgress(db, userId).map((r) => r.itemId)).toEqual(['iptv-m1']);
	});

	it('keeps nothing for catch-up recordings', () => {
		const { db, userId } = setup();
		recordProgress(db, userId, '1032-1793640600', {
			time: 10 * MIN,
			watchedAt: null,
			finished: false
		});
		expect(inProgress(db, userId)).toEqual([]);
	});

	it('is per user', () => {
		const { db, userId } = setup();
		const other = insertUser(db).id;
		recordProgress(db, userId, 'iptv-m1', { time: 10 * MIN, watchedAt: null, finished: false });
		expect(withProgress(db, other, [movie('iptv-m1')])[0].viewOffset).toBeUndefined();
	});
});

describe('setIptvWatched', () => {
	it('marks titles watched and unwatched, counting episodes for seasons and shows', () => {
		const { db, userId } = setup();
		const episodes = ['iptv-e6-1', 'iptv-e6-2', 'iptv-e6-3'].map((id) =>
			baseItem({ id, type: 'episode', title: id })
		);
		recordProgress(db, userId, 'iptv-e6-3', { time: 5 * MIN, watchedAt: null, finished: false });
		setIptvWatched(db, userId, ['iptv-e6-1', 'iptv-e6-2', 'iptv-s6'], true);
		const season = baseItem({ id: 'iptv-s6-1', type: 'season', title: 'Season 1' });
		expect(withEpisodeCounts(db, userId, season, episodes)).toMatchObject({
			leafCount: 3,
			viewedLeafCount: 2,
			watched: false
		});
		setIptvWatched(db, userId, ['iptv-e6-3'], true);
		expect(withEpisodeCounts(db, userId, season, episodes).watched).toBe(true);
		expect(inProgress(db, userId)).toEqual([]);
		setIptvWatched(db, userId, ['iptv-e6-1'], false);
		expect(withProgress(db, userId, episodes).map((e) => e.watched)).toEqual([false, true, true]);
	});
});
