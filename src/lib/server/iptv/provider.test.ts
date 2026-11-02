import { beforeAll, describe, expect, it } from 'vitest';
import { toMovie, toShow } from './catalog';
import { parseIptvId } from './details';
import { cleanTitle, decodeEntities } from './provider';

beforeAll(() => {
	// Image URLs are signed with a key derived from the app's.
	process.env.PUBLIC_ORIGIN = 'https://plex.example.com';
	process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');
});

describe('cleanTitle', () => {
	it('drops the language tag and takes the year out', () => {
		expect(cleanTitle('NL ▎ Pushpa 2 - The Rule')).toEqual({ title: 'Pushpa 2 - The Rule' });
		expect(cleanTitle('NL ▎ De Tweeling (2002)')).toEqual({ title: 'De Tweeling', year: 2002 });
		expect(cleanTitle('EN | Heat [1995]')).toEqual({ title: 'Heat', year: 1995 });
		expect(cleanTitle('Soldaat van Oranje - 1977')).toEqual({
			title: 'Soldaat van Oranje',
			year: 1977
		});
		expect(cleanTitle('Blade Runner 2049')).toEqual({ title: 'Blade Runner 2049' });
		expect(cleanTitle('(2002)')).toEqual({ title: '(2002)' });
	});

	it('decodes HTML entities', () => {
		expect(cleanTitle('NL ▎ Parels &amp; zwijnen').title).toBe('Parels & zwijnen');
		expect(decodeEntities('&#233;&#xE9;&quot;&bogus;')).toBe('éé"&bogus;');
	});
});

describe('catalogue listings', () => {
	it('turn provider movies into library items', () => {
		const movie = toMovie(
			{
				stream_id: 5001,
				name: 'NL ▎ De Tweeling (2002)',
				stream_icon: 'https://img.example/p.jpg',
				rating: '7.5',
				added: '1700000000',
				container_extension: 'mkv'
			},
			'10'
		);
		expect(movie?.extension).toBe('mkv');
		expect(movie?.categories).toEqual(['10']);
		expect(movie?.item).toMatchObject({
			id: 'iptv-m5001',
			type: 'movie',
			title: 'De Tweeling',
			year: 2002,
			addedAt: 1_700_000_000_000,
			ratings: [{ source: 'IPTV', type: 'audience', value: 7.5 }],
			watched: false
		});
		expect(movie?.item.thumb).toMatch(/^\/img\//);
	});

	it('turn provider series into shows, and skip broken entries', () => {
		const show = toShow(
			{
				series_id: '6001',
				name: 'NL ▎ Parels &amp; zwijnen',
				cover: 'https://img.example/c.jpg',
				backdrop_path: ['https://img.example/b.jpg'],
				plot: 'Een sitcom.',
				genre: 'Comedy, Drama',
				releaseDate: '2023-01-04',
				rating: 0
			},
			'30'
		);
		expect(show?.item).toMatchObject({
			id: 'iptv-s6001',
			type: 'show',
			title: 'Parels & zwijnen',
			year: 2023,
			genres: ['Comedy', 'Drama'],
			ratings: []
		});
		expect(show?.item.art).toMatch(/^\/img\//);
		expect(toShow({ name: 'no id' }, '30')).toBeNull();
		expect(toMovie({ stream_id: '../1', name: 'x' }, '10')).toBeNull();
	});
});

describe('parseIptvId', () => {
	it('tells movies, shows, seasons and episodes apart', () => {
		expect(parseIptvId('iptv-m5001')).toEqual({ kind: 'movie', streamId: '5001' });
		expect(parseIptvId('iptv-s6001')).toEqual({ kind: 'show', seriesId: '6001' });
		expect(parseIptvId('iptv-s6001-2')).toEqual({ kind: 'season', seriesId: '6001', season: 2 });
		expect(parseIptvId('iptv-e6001-7003')).toEqual({
			kind: 'episode',
			seriesId: '6001',
			episodeId: '7003'
		});
		expect(parseIptvId('iptv-x1')).toBeNull();
		expect(parseIptvId('12345')).toBeNull();
	});
});
