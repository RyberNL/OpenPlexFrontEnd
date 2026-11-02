import { describe, expect, it } from 'vitest';
import { timeshiftUrl, toArchive } from './xtream';
import { parseXepg } from './threadfin';
import { matchRecordings, parseRecordingId, recordingId, type CatalogEntry } from './catalog';
import { rewriteCatchupPlaylist } from './stream';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const account = { base: 'http://provider.example:8080', username: 'jan', password: 'p@ss/1' };

describe('parseXepg', () => {
	it('maps active channels with Xtream live URLs to their provider stream', () => {
		const channels = parseXepg({
			a: {
				'x-active': true,
				'x-channelID': '1032',
				url: 'http://provider.example:8080/live/jan/p%40ss%2F1/12345.ts'
			},
			b: { 'x-active': false, 'x-channelID': '1033', url: 'http://h/live/u/p/2.ts' },
			c: { 'x-active': true, 'x-channelID': '1034', url: 'http://h/some/other/stream.m3u8' },
			d: { 'x-active': true, 'x-channelID': 1035, url: 'https://h:1/live/u/p/77' },
			e: 'not an entry'
		});
		expect([...channels.keys()]).toEqual(['1032', '1035']);
		expect(channels.get('1032')).toEqual({ account, streamId: '12345' });
		expect(channels.get('1035')?.account.base).toBe('https://h:1');
	});

	it('is empty for anything else', () => {
		expect(parseXepg(null).size).toBe(0);
		expect(parseXepg([1, 2]).size).toBe(0);
	});
});

describe('toArchive', () => {
	const now = Date.UTC(2026, 10, 2, 19, 0);
	const listing = (start: number, minutes: number, fields: Record<string, unknown> = {}) => ({
		title: b64('NOS Journaal'),
		description: b64('Het nieuws.'),
		start: 'unused',
		start_timestamp: String(start / 1000),
		stop_timestamp: String(start / 1000 + minutes * 60),
		has_archive: 1,
		...fields
	});

	it('keeps recorded programmes that ended, decoded and in order', () => {
		const earlier = now - 3 * 3600_000;
		const programmes = toArchive(
			{
				epg_listings: [
					listing(now - 3600_000, 30, {
						title: b64('Één tegen 100'),
						start: '2026-11-02 19:00:00'
					}),
					listing(earlier, 15, { start: '2026-11-02 17:00:00', description: null }),
					listing(now - 600_000, 30), // still on
					listing(now - 7200_000, 30, { has_archive: '0' }), // not recorded
					listing(now - 3600_000, 30) // listed twice
				]
			},
			now
		);
		expect(programmes).toEqual([
			{
				title: 'NOS Journaal',
				summary: undefined,
				beginsAt: earlier,
				endsAt: earlier + 15 * 60_000,
				start: '2026-11-02 17:00:00'
			},
			{
				title: 'Één tegen 100',
				summary: 'Het nieuws.',
				beginsAt: now - 3600_000,
				endsAt: now - 1800_000,
				start: '2026-11-02 19:00:00'
			}
		]);
	});

	it('is empty for an unexpected answer', () => {
		expect(toArchive({ epg_listings: 'nope' }, now)).toEqual([]);
		expect(toArchive(null, now)).toEqual([]);
	});
});

describe('timeshiftUrl', () => {
	const beginsAt = Date.UTC(2026, 10, 2, 6, 0);
	const programme = { start: '2026-11-02 07:00:00', beginsAt, endsAt: beginsAt + 15 * 60_000 };

	it('asks for the programme in the provider time zone, plus a few minutes', () => {
		const { url, minutes } = timeshiftUrl(account, '12345', programme, beginsAt + 86_400_000);
		expect(minutes).toBe(20);
		expect(url).toBe(
			'http://provider.example:8080/timeshift/jan/p%40ss%2F1/20/2026-11-02:07-00/12345.ts'
		);
	});

	it('asks for no more than has aired', () => {
		expect(timeshiftUrl(account, '1', programme, beginsAt + 17 * 60_000).minutes).toBe(17);
	});

	it('refuses a start it cannot read', () => {
		expect(() => timeshiftUrl(account, '1', { ...programme, start: 'soon' })).toThrow();
	});
});

describe('recording ids', () => {
	it('round-trip, also for channel ids with dashes', () => {
		const at = Date.UTC(2026, 10, 2, 6, 0);
		expect(parseRecordingId(recordingId('1032', at))).toEqual({ channelId: '1032', beginsAt: at });
		expect(parseRecordingId(recordingId('a-b.c', at))).toEqual({
			channelId: 'a-b.c',
			beginsAt: at
		});
		expect(parseRecordingId('1032')).toBeNull();
		expect(parseRecordingId('../x-1793644998')).toBeNull();
	});
});

describe('matchRecordings', () => {
	const entry = (title: string, beginsAt: number) =>
		({
			recording: { id: `1-${beginsAt}`, channelId: '1', title, beginsAt, endsAt: beginsAt + 1 }
		}) as CatalogEntry;
	const entries = [
		entry('Één tegen 100', 1),
		entry('NOS Journaal 07.00 uur', 2),
		entry('NOS Journaal 20.00 uur', 3),
		entry('Studio Sport', 4)
	];

	it('matches every word, ignoring case and accents, newest first', () => {
		expect(matchRecordings(entries, 'journaal nos').map((r) => r.beginsAt)).toEqual([3, 2]);
		expect(matchRecordings(entries, 'een TEGEN').map((r) => r.title)).toEqual(['Één tegen 100']);
		expect(matchRecordings(entries, '   ')).toEqual([]);
		expect(matchRecordings(entries, 'nos', 1)).toHaveLength(1);
	});
});

describe('rewriteCatchupPlaylist', () => {
	it('sends segments through the relay and starts at the beginning', () => {
		const playlist = [
			'#EXTM3U',
			'#EXT-X-VERSION:3',
			'#EXT-X-PLAYLIST-TYPE:EVENT',
			'#EXTINF:6.000000,',
			's00000.ts',
			'#EXTINF:6.000000,',
			'../../etc/passwd',
			''
		].join('\n');
		expect(rewriteCatchupPlaylist(playlist, 'abc')).toBe(
			[
				'#EXTM3U',
				'#EXT-X-START:TIME-OFFSET=0,PRECISE=YES',
				'#EXT-X-VERSION:3',
				'#EXT-X-PLAYLIST-TYPE:EVENT',
				'#EXTINF:6.000000,',
				'/stream/abc/hls/iptv/s00000.ts',
				'#EXTINF:6.000000,',
				''
			].join('\n')
		);
	});
});
