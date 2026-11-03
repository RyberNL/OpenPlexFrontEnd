import { describe, expect, it } from 'vitest';
import { labelSources } from './sources';

const item = (
	id: string,
	title: string,
	extra: { year?: number; imdbId?: string; type?: string } = {}
) => ({
	id,
	title,
	type: (extra.type ?? 'movie') as 'movie',
	year: extra.year,
	imdbId: extra.imdbId
});

describe('labelSources', () => {
	it('labels a title that comes from Plex and the IPTV provider, and nothing else', () => {
		const labelled = labelSources([
			item('160', '2 Fast 2 Furious', { year: 2003, imdbId: 'tt0322259' }),
			item('iptv-m1', '2 Fast 2 Furious', { imdbId: 'tt0322259' }),
			item('161', 'Zwartboek', { year: 2006 }),
			item('iptv-m2', 'Zwartboek!', { year: 2006 }),
			item('iptv-m3', 'Heat', { year: 1995 }),
			item('162', 'Heat', { year: 1995, type: 'show' }),
			item('163', 'Only in Plex')
		]);
		expect(labelled.map((i) => i.source)).toEqual([
			'Plex',
			'IPTV',
			'Plex',
			'IPTV',
			undefined,
			undefined,
			undefined
		]);
	});

	it('does not label two copies from the same source', () => {
		const labelled = labelSources([item('iptv-m1', 'Heat'), item('iptv-m2', 'Heat')]);
		expect(labelled.map((i) => i.source)).toEqual([undefined, undefined]);
	});
});
