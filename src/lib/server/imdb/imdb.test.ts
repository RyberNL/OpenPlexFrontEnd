import http from 'node:http';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaItem } from '#lib/plex-types.js';
import { iptvImdb } from '../db/schema';
import { compareImdb, lettersInOrder, parseLibraryQuery } from '../plex/api';
import { testDb } from '../test-utils';
import { ratingsOf, ratingsSyncedAt, syncImdbRatings, withImdbRatings } from './ratings';
import { findImdb, type TmdbGet } from './tmdb';
import { qualityOf } from '../iptv/media';
import { fromTmdb } from '../iptv/tmdb-details';

const item = (fields: Partial<MediaItem> & { id: string }): MediaItem => ({
	type: 'movie',
	title: fields.id,
	watched: false,
	viewCount: 0,
	ratings: [],
	genres: [],
	directors: [],
	writers: [],
	cast: [],
	versions: [],
	markers: [],
	chapters: [],
	extras: [],
	...fields
});

let server: http.Server;
let url = '';
beforeAll(async () => {
	const file = zlib.gzipSync(
		'tconst\taverageRating\tnumVotes\ntt0111161\t9.3\t3000000\ntt0068646\t9.2\t2000000\nbroken line\n'
	);
	server = http.createServer((_req, res) => res.end(file));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	url = `http://127.0.0.1:${(server.address() as { port: number }).port}/ratings.tsv.gz`;
});
afterAll(() => server.close());

describe('IMDb ratings', () => {
	it('are read from the gzipped file and replace the earlier ones', async () => {
		const db = testDb();
		expect(await syncImdbRatings(db, url, 1000)).toBe(2);
		expect(ratingsSyncedAt(db)).toBe(1000);
		expect(ratingsOf(db, ['tt0111161', 'tt0068646', 'tt1'])).toEqual(
			new Map([
				['tt0111161', 9.3],
				['tt0068646', 9.2]
			])
		);
	});

	it('go first on items: Plex ones by their IMDb id, IPTV ones by the id found for them', async () => {
		const db = testDb();
		await syncImdbRatings(db, url);
		db.insert(iptvImdb)
			.values([
				{ itemId: 'iptv-m1', imdbId: 'tt0068646', checkedAt: 1 },
				{ itemId: 'iptv-m2', imdbId: null, checkedAt: 1 }
			])
			.run();
		const [plex, iptv, unmatched, unknown] = withImdbRatings(
			[
				item({
					id: '160',
					imdbId: 'tt0111161',
					ratings: [{ source: 'Rotten Tomatoes', type: 'critic', value: 9 }]
				}),
				item({ id: 'iptv-m1', ratings: [{ source: 'IPTV', type: 'audience', value: 7 }] }),
				item({ id: 'iptv-m2', ratings: [{ source: 'IPTV', type: 'audience', value: 7 }] }),
				item({ id: '161', imdbId: 'tt9' })
			],
			db
		);
		expect(plex.ratings.map((r) => [r.source, r.value])).toEqual([
			['IMDb', 9.3],
			['Rotten Tomatoes', 9]
		]);
		// IMDb's replaces the provider's own rating.
		expect(iptv.ratings).toEqual([{ source: 'IMDb', type: 'audience', value: 9.2 }]);
		expect(iptv.imdbId).toBe('tt0068646');
		expect(unmatched.ratings[0].source).toBe('IPTV');
		expect(unknown.ratings).toEqual([]);
	});

	it('come with TMDB release dates for IPTV items, and a year where the name has none', () => {
		const db = testDb();
		db.insert(iptvImdb)
			.values([
				{ itemId: 'iptv-m1', imdbId: null, checkedAt: 1, releaseDate: '2003-06-06', datedAt: 1 },
				{ itemId: 'iptv-m2', imdbId: null, checkedAt: 1, releaseDate: '1999-01-01', datedAt: 1 }
			])
			.run();
		const [dated, named] = withImdbRatings(
			[item({ id: 'iptv-m1' }), item({ id: 'iptv-m2', year: 2000 })],
			db
		);
		expect(dated).toMatchObject({ releaseDate: '2003-06-06', year: 2003 });
		expect(named).toMatchObject({ releaseDate: '1999-01-01', year: 2000 });
	});

	it('are left out without a database (unit tests, before start)', () => {
		const items = [item({ id: '1', imdbId: 'tt0111161' })];
		expect(withImdbRatings(items)).toBe(items);
	});
});

describe('findImdb', () => {
	function fakeTmdb(routes: Record<string, unknown>) {
		const calls: string[] = [];
		const get: TmdbGet = async (path, params = {}) => {
			const query = Object.entries(params)
				.filter(([, v]) => v !== undefined)
				.map(([k, v]) => `${k}=${v}`)
				.join('&');
			calls.push(query ? `${path}?${query}` : path);
			return routes[calls.at(-1)!] ?? routes[path] ?? null;
		};
		return { get, calls };
	}

	it('searches a movie by title and year, then reads its IMDb id', async () => {
		const { get, calls } = fakeTmdb({
			'/search/movie?query=Zwartboek&year=2006&include_adult=false': { results: [{ id: 9 }] },
			'/movie/9': { imdb_id: 'tt0389557', release_date: '2006-09-14' }
		});
		expect(await findImdb(get, 'movie', { name: 'Zwartboek', year: 2006 })).toEqual({
			tmdbId: 9,
			imdbId: 'tt0389557',
			releaseDate: '2006-09-14'
		});
		expect(calls).toHaveLength(2);
	});

	it('tries again without the year, and uses a known TMDB id directly', async () => {
		const { get, calls } = fakeTmdb({
			'/search/tv?query=Parels&first_air_date_year=2022&include_adult=false': { results: [] },
			'/search/tv?query=Parels&include_adult=false': { results: [{ id: 7 }] },
			'/tv/7?append_to_response=external_ids': {
				first_air_date: '2022-03-01',
				external_ids: { imdb_id: 'tt9900001' }
			},
			'/movie/5': { imdb_id: 'tt0000005', release_date: '' }
		});
		expect(await findImdb(get, 'tv', { name: 'Parels', year: 2022 })).toEqual({
			tmdbId: 7,
			imdbId: 'tt9900001',
			releaseDate: '2022-03-01'
		});
		expect(await findImdb(get, 'movie', { name: 'x', tmdbId: 5 })).toEqual({
			tmdbId: 5,
			imdbId: 'tt0000005',
			releaseDate: null
		});
		expect(calls).toHaveLength(4);
	});

	it('finds nothing without a match; a match without IMDb id still has its date', async () => {
		const { get } = fakeTmdb({
			'/search/movie?query=None&include_adult=false': { results: [] },
			'/search/movie?query=NoImdb&include_adult=false': { results: [{ id: 3 }] },
			'/movie/3': { imdb_id: '', release_date: '2001-01-02' }
		});
		expect(await findImdb(get, 'movie', { name: 'None' })).toBeNull();
		expect(await findImdb(get, 'movie', { name: 'NoImdb' })).toEqual({
			tmdbId: 3,
			imdbId: null,
			releaseDate: '2001-01-02'
		});
	});
});

describe('sorting', () => {
	it('reads the direction, defaulting per sort', () => {
		const q = (s: string) => parseLibraryQuery(new URLSearchParams(s));
		expect(q('')).toMatchObject({ sort: 'title', dir: 'asc' });
		expect(q('sort=rating')).toMatchObject({ sort: 'rating', dir: 'desc' });
		expect(q('sort=imdb&dir=asc')).toMatchObject({ sort: 'imdb', dir: 'asc' });
		expect(q('sort=bogus&dir=sideways')).toMatchObject({ sort: 'title', dir: 'asc' });
	});

	it('sorts by IMDb rating either way, unrated titles last', () => {
		const rated = (id: string, value?: number) =>
			item({
				id,
				ratings: value === undefined ? [] : [{ source: 'IMDb', type: 'audience', value }]
			});
		const items = [rated('b', 7), rated('none'), rated('a', 9), rated('c', 7)];
		expect([...items].sort(compareImdb('desc')).map((i) => i.id)).toEqual(['a', 'b', 'c', 'none']);
		expect([...items].sort(compareImdb('asc')).map((i) => i.id)).toEqual(['b', 'c', 'a', 'none']);
	});

	it('reverses the letter index for Z → A', () => {
		const index = [
			{ letter: '#', offset: 0, count: 2 },
			{ letter: 'A', offset: 2, count: 3 },
			{ letter: 'Z', offset: 5, count: 1 }
		];
		expect(lettersInOrder(index, 'asc')).toBe(index);
		expect(lettersInOrder(index, 'desc')).toEqual([
			{ letter: 'Z', offset: 0, count: 1 },
			{ letter: 'A', offset: 1, count: 3 },
			{ letter: '#', offset: 4, count: 2 }
		]);
	});
});

describe('IPTV title details', () => {
	beforeAll(() => {
		// Photos are relayed through signed image URLs.
		process.env.PUBLIC_ORIGIN ??= 'https://plex.example.com';
		process.env.APP_ENCRYPTION_KEY ??= Buffer.alloc(32, 6).toString('base64');
	});

	it("take TMDB's cast with roles and photos, its director, writers and studio", () => {
		const extra = fromTmdb({
			tagline: 'Tag',
			release_date: '2006-09-14',
			production_companies: [{ name: 'Fu Works' }],
			credits: {
				cast: [
					{ name: 'Carice van Houten', character: 'Rachel', profile_path: '/c.jpg' },
					{ name: 'Nobody', character: '', profile_path: '../../etc' }
				],
				crew: [
					{ name: 'Paul Verhoeven', job: 'Director' },
					{ name: 'Gerard Soeteman', job: 'Screenplay' },
					{ name: 'Gerard Soeteman', job: 'Writer' },
					{ name: 'Someone', job: 'Editor' }
				]
			}
		})!;
		expect(extra).toMatchObject({ tagline: 'Tag', releaseDate: '2006-09-14', studio: 'Fu Works' });
		expect(extra.cast?.[0]).toMatchObject({ id: null, name: 'Carice van Houten', role: 'Rachel' });
		expect(extra.cast?.[0].thumb).toMatch(/^\/img\//);
		// An odd image path isn't relayed.
		expect(extra.cast?.[1]).toEqual({
			id: null,
			name: 'Nobody',
			role: undefined,
			thumb: undefined
		});
		expect(extra.directors?.map((p) => p.name)).toEqual(['Paul Verhoeven']);
		expect(extra.writers?.map((p) => p.name)).toEqual(['Gerard Soeteman']);
		// A show's creators stand in for its directors.
		expect(fromTmdb({ created_by: [{ name: 'Creator' }] })?.directors?.[0].name).toBe('Creator');
	});

	it('label quality from the probed picture', () => {
		const probe = (height: number, codec = 'h264') => ({
			video: { index: 0, codec, height },
			audio: [],
			subtitles: []
		});
		expect(qualityOf(probe(2160, 'hevc'))).toBe('4K HEVC');
		expect(qualityOf(probe(1080))).toBe('1080p');
		expect(qualityOf(probe(576))).toBe('SD');
		expect(qualityOf(null)).toBeUndefined();
	});
});
