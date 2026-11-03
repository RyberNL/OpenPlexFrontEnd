import fs from 'node:fs';
import path from 'node:path';
import { E2E_DATA_DIR } from '../playwright.config';
import { expect, test } from './support/test';
import { signInAs } from './support/auth';
import { e2eDb, mapToPlexOwner, seedUser } from './support/db';
import { fakePms, fakePmsRequests, fakeVodFiles as vodFiles } from './support/fake-pms';
import { startPlayback } from './support/playback';
import { waitUntilPlaying } from './support/player';

/** Which provider categories are offered (as the admin page saves them). */
function offerCategories(selection: { movie: string[]; series: string[] } | null) {
	const db = e2eDb();
	db.prepare("DELETE FROM app_settings WHERE key = 'iptv.categories'").run();
	if (selection) {
		db.prepare("INSERT INTO app_settings (key, value) VALUES ('iptv.categories', ?)").run(
			JSON.stringify(selection)
		);
	}
	db.close();
}

const NL = { movie: ['10', '11'], series: ['30'] };
/** Requests that change something must come from the app's origin. */
const ORIGIN = { origin: 'http://localhost:4173' };

const transcodes = () => {
	try {
		return fs.readdirSync(path.join(E2E_DATA_DIR, 'iptv'));
	} catch {
		return [];
	}
};

test.beforeEach(async ({ context }) => {
	test.skip(!test.info().project.name.endsWith('desktop'), 'One viewport per engine is enough');
	await fakePms('provider-free');
	offerCategories(NL);
	const user = await seedUser({ role: 'admin' });
	mapToPlexOwner(user.id);
	await signInAs(context, user.id);
});
test.afterEach(async () => {
	offerCategories(null);
	await fakePms('provider-free');
});

test('an admin picks provider categories, which become the IPTV libraries', async ({ page }) => {
	offerCategories(null);
	await page.goto('/');
	const sidebar = page.getByRole('navigation', { name: 'Main' });
	await expect(sidebar.getByRole('link', { name: 'IPTV Films' })).toHaveCount(0);

	await page.goto('/admin/users');
	await page.getByRole('link', { name: 'IPTV' }).click();
	await expect(page).toHaveURL('/admin/iptv');
	const movies = page.getByRole('group', { name: /Movies/ });
	await movies.locator('summary', { hasText: /^NL/ }).click();
	await movies.getByLabel('NL ▎NETFLIX').check();
	await movies.getByLabel('NL ▎VIDEOLAND').check();
	const series = page.getByRole('group', { name: /Series/ });
	await series.locator('summary', { hasText: /^NL/ }).click();
	await series.getByLabel('NL ▎NPO +').check();
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

	await page.goto('/');
	await sidebar.getByRole('link', { name: 'IPTV Films' }).click();
	await expect(page).toHaveURL('/library/iptv-movies');
	await expect(page.getByRole('heading', { name: 'IPTV Films' })).toBeVisible();
	// Zwartboek is in both categories: listed once. Heat (EN ▎HBO) isn't offered.
	await expect(page.getByText('3 movies')).toBeVisible();
	await expect(page.getByText('De Tweeling')).toBeVisible();
	await expect(page.getByText('Heat')).toHaveCount(0);

	await page.getByRole('button', { name: /^Filters/ }).click();
	await page.getByLabel('Category').selectOption({ label: 'NL ▎VIDEOLAND' });
	await expect(page.getByText('2 movies')).toBeVisible();
	await expect(page.getByText('De Tweeling')).toHaveCount(0);

	await page.getByRole('link', { name: 'IPTV Series' }).first().click();
	await expect(page).toHaveURL('/library/iptv-series');
	await expect(page.getByText('Parels & zwijnen')).toBeVisible();
});

test('on a phone, the IPTV libraries share one tab', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto('/');
	const tabs = page.getByRole('navigation', { name: 'Tabs' });
	await expect(tabs.getByRole('link')).toHaveText([
		'Home',
		'Films',
		'Tv-series',
		'IPTV',
		'Live TV',
		'Account'
	]);
	await tabs.getByRole('link', { name: 'IPTV' }).click();
	await expect(page).toHaveURL('/library/iptv-movies');
	await page.getByRole('link', { name: 'IPTV Series' }).first().click();
	await expect(tabs.getByRole('link', { name: 'IPTV' })).toHaveAttribute('aria-current', 'page');
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
	expect(overflow).toBeLessThanOrEqual(0);
});

test('a provider movie shows its details and plays as it is, with Dutch subtitles', async ({
	page
}) => {
	await page.goto('/item/iptv-m5002');
	await expect(page.getByRole('heading', { name: 'Zwartboek' })).toBeVisible();
	await expect(page.getByText('Het verhaal van')).toBeVisible();
	await expect(page.getByText('Paul Verhoeven')).toBeVisible();

	const earlier = transcodes();
	await page.getByRole('link', { name: /^Play/ }).first().click();
	await expect(page).toHaveURL(/\/watch\/iptv-m5002/);
	await waitUntilPlaying(page);
	await expect(page.getByTestId('player-title')).toHaveText('Zwartboek');
	// The English film gets its Dutch subtitles; the first cue is at 0:01–0:04.
	await expect(page.getByTestId('subtitle-cue')).toHaveText('First line of dialogue', {
		timeout: 10_000
	});
	expect(await vodFiles()).toContain('5002');
	const mine = transcodes().filter((d) => !earlier.includes(d));
	expect(mine).toHaveLength(1);

	await page.getByRole('button', { name: 'Back' }).first().click();
	await expect.poll(transcodes).not.toContain(mine[0]);
});

test('the server copies H.264 and converts older video, and says why', async ({ page }) => {
	const request = page.request;
	offerCategories({ movie: ['10', '20'], series: [] });
	const copied = await startPlayback(request, 'iptv-m5001');
	expect(copied.status).toBe(200);
	expect(copied.body).toMatchObject({ method: 'directstream', kind: 'hls', streamOffset: 0 });
	expect(copied.body.subtitle).toMatchObject({ codec: 'vtt' });

	// Copied from 0:11, the picture starts at the keyframe before it (0:10.023): the player is told,
	// so its clock and the subtitles match the picture, and it skips ahead to 0:11 itself.
	const resumed = await startPlayback(request, 'iptv-m5001', { offset: 11_000 });
	expect(resumed.status).toBe(200);
	expect(resumed.body).toMatchObject({ method: 'directstream', startAt: 11_000 });
	expect(resumed.body.streamOffset).toBeGreaterThan(9_900);
	expect(resumed.body.streamOffset).toBeLessThan(10_200);

	// Starting another title on the same browser gives the provider connection to it.
	const converted = await startPlayback(request, 'iptv-m5004', { offset: 5000 });
	expect(converted.status).toBe(200);
	expect(converted.body).toMatchObject({ method: 'transcode', streamOffset: 5000, startAt: 5000 });
	expect(converted.body.reason).toContain('MPEG4 video is converted to H.264');
	expect(converted.body.reason).toContain('AC3 audio is converted to AAC');
	const playlist = await request.get(converted.body.src);
	expect(playlist.status()).toBe(200);
	expect(await playlist.text()).toContain('/hls/iptv/s00000.ts');
	await request.delete(`/api/playback/${converted.body.playbackId}`, { headers: ORIGIN });
});

test('a series lists its seasons and episodes, and knows the next episode', async ({ page }) => {
	const request = page.request;
	await page.goto('/item/iptv-s6001');
	await expect(page.getByRole('heading', { name: 'Parels & zwijnen' })).toBeVisible();
	await page
		.getByRole('link', { name: /Seizoen 1/ })
		.first()
		.click();
	await expect(page).toHaveURL('/item/iptv-s6001-1');
	await expect(page.getByText('Parels & zwijnen - S01E02')).toBeVisible();

	const started = await startPlayback(request, 'iptv-e6001-7002');
	expect(started.status, JSON.stringify(started.body)).toBe(200);
	expect(started.body.item).toMatchObject({ type: 'episode', parentIndex: 1, index: 2 });
	const next = await (await request.get(`/api/playback/${started.body.playbackId}/next`)).json();
	expect(next.next).toMatchObject({ id: 'iptv-e6001-7003', parentIndex: 2, index: 1 });
	await request.delete(`/api/playback/${started.body.playbackId}`, { headers: ORIGIN });
});

test('search finds the offered provider titles', async ({ page }) => {
	await page.goto('/search?q=zwartboek');
	await expect(page.getByRole('region', { name: 'Movies' })).toContainText('Zwartboek');
	// Heat is in a category that isn't offered.
	await page.goto('/search?q=heat');
	await expect(page.getByRole('heading', { name: 'Search' })).toBeAttached();
	await expect(page.getByText('Heat', { exact: true })).toHaveCount(0);
});

test('while the provider stream is in use, playing says so', async ({ page }) => {
	const request = page.request;
	await fakePms('provider-busy');
	const busy = await startPlayback(request, 'iptv-m5001');
	expect(busy.status).toBe(409);
	expect(busy.body.code).toBe('provider_busy');
});

test('titles outside the offered categories are not found, and only admins pick them', async ({
	page,
	context
}) => {
	expect((await page.goto('/item/iptv-m5004'))?.status()).toBe(404);
	expect((await page.goto('/library/iptv-nothing'))?.status()).toBe(404);
	offerCategories({ movie: [], series: ['30'] });
	expect((await page.goto('/library/iptv-movies'))?.status()).toBe(404);

	const user = await seedUser();
	mapToPlexOwner(user.id);
	await context.clearCookies();
	await signInAs(context, user.id);
	expect((await page.goto('/admin/iptv'))?.status()).toBe(403);
});

/** A timeline report, as the player sends it every few seconds. */
async function report(page: import('@playwright/test').Page, playbackId: string, time: number) {
	const response = await page.request.post(`/api/playback/${playbackId}/timeline`, {
		data: { state: 'playing', time, duration: 30_000 },
		headers: ORIGIN
	});
	expect(response.status()).toBe(204);
}

test('a provider title resumes where it was left, and shows under Continue Watching', async ({
	page
}) => {
	const first = await startPlayback(page.request, 'iptv-m5002');
	await report(page, first.body.playbackId, 12_000);
	await page.request.delete(`/api/playback/${first.body.playbackId}`, { headers: ORIGIN });

	await page.goto('/item/iptv-m5002');
	await expect(page.getByRole('link', { name: /Resume from 0:12/ })).toBeVisible();
	await page.goto('/');
	await expect(page.getByRole('region', { name: 'Continue Watching' })).toContainText('Zwartboek');

	const resumed = await startPlayback(page.request, 'iptv-m5002', { from: 'resume' });
	// The stream starts at the keyframe before 0:12 (0:10.023); the player skips ahead to 0:12.
	expect(resumed.body).toMatchObject({ startAt: 12_000 });
	expect(resumed.body.streamOffset).toBeGreaterThan(9_900);
	expect(resumed.body.streamOffset).toBeLessThanOrEqual(12_000);
	expect(resumed.body.item.viewOffset).toBe(12_000);

	// Near the end, it counts as watched: no position to resume, and gone from Unwatched.
	await report(page, resumed.body.playbackId, 28_000);
	await page.request.delete(`/api/playback/${resumed.body.playbackId}`, { headers: ORIGIN });
	await page.goto('/item/iptv-m5002');
	await expect(page.getByRole('button', { name: 'Mark as unwatched' })).toBeVisible();
	await expect(page.getByRole('link', { name: /Resume/ })).toHaveCount(0);
	await page.goto('/library/iptv-movies?unwatched=1');
	await expect(page.getByText('2 movies')).toBeVisible();
	await expect(page.getByText('Zwartboek')).toHaveCount(0);
});

test('a season can be marked watched, and the show offers the next episode', async ({ page }) => {
	await page.goto('/item/iptv-s6001-1');
	await page.getByRole('button', { name: /^Mark as watched/ }).click();
	await expect(page.getByRole('button', { name: /^Mark as unwatched/ })).toBeVisible();

	await page.goto('/item/iptv-s6001');
	// Season 1 seen: next up is season 2's first episode.
	await expect(page.getByRole('link', { name: /Play|S2/ }).first()).toBeVisible();
	await expect(page.getByText('Parels & zwijnen - S02E01')).toBeVisible();
	await expect(page.getByText('1 unwatched')).toBeVisible();
});

test('a title from both Plex and the IPTV provider says where each comes from', async ({
	page
}) => {
	offerCategories({ movie: ['20'], series: [] });
	await page.goto('/search?q=fast');
	const movies = page.getByRole('region', { name: 'Movies' });
	const plex = movies.getByTestId('poster-card').filter({ hasText: '2 Fast 2 Furious' });
	await expect(plex).toHaveCount(2);
	await expect(plex.getByTestId('source-label')).toHaveText(['Plex', 'IPTV']);
	await expect(plex.nth(1)).toHaveAttribute('href', '/item/iptv-m5005');
	// A title from one source only has no label.
	await page.goto('/search?q=heat');
	await expect(
		page.getByRole('region', { name: 'Movies' }).getByTestId('source-label')
	).toHaveCount(0);
});

test('IPTV pages seen before are served without asking the provider again', async ({ page }) => {
	const providerCalls = async () =>
		(await fakePmsRequests()).filter((r) => r.path === '/player_api.php').length;
	const visit = async () => {
		await page.goto('/library/iptv-movies');
		await expect(page.getByText('De Tweeling')).toBeVisible();
		await page.goto('/item/iptv-m5002');
		await expect(page.getByRole('heading', { name: 'Zwartboek' })).toBeVisible();
		await page.goto('/item/iptv-s6001-1');
		await expect(page.getByText('Parels & zwijnen - S01E02')).toBeVisible();
	};
	await visit();
	const before = await providerCalls();
	await visit();
	expect(await providerCalls()).toBe(before);
});

test('a provider movie page has a way back, its date, cast, category and file details', async ({
	page
}) => {
	offerCategories(NL);
	await page.goto('/library/iptv-movies');
	await page.getByText('Zwartboek').click();
	await expect(page).toHaveURL('/item/iptv-m5002');
	const about = page.getByRole('definition');
	await expect(page.getByText('14 September 2006')).toBeVisible();
	await expect(about.filter({ hasText: 'NL ▎NETFLIX, NL ▎VIDEOLAND' })).toBeVisible();
	// The file is probed while the page shows (the provider connection is free): its subtitles.
	await expect(page.getByTestId('subtitle-list')).toHaveText('Dutch', { timeout: 15_000 });
	await expect(page.getByRole('list', { name: 'Media details' })).toContainText('H.264');
	await expect(page.getByRole('list', { name: 'Cast' })).toContainText('Carice van Houten');
	await page.getByRole('button', { name: 'Back' }).click();
	await expect(page).toHaveURL('/library/iptv-movies');
});

test('copies of the same film are labelled with their category and quality', async ({ page }) => {
	offerCategories({ movie: ['20', '21'], series: [] });
	await page.goto('/library/iptv-movies');
	const copies = page.getByTestId('poster-card').filter({ hasText: '2 Fast 2 Furious' });
	await expect(copies).toHaveCount(2);
	await expect(copies.getByTestId('source-label')).toHaveText(['EN ▎HBO', 'EN ▎4K MOVIES']);
	// Once a copy's file has been looked at, its label says its quality too.
	await page.goto('/item/iptv-m5006');
	await expect(page.getByTestId('subtitle-list')).toHaveText('Dutch', { timeout: 15_000 });
	await page.goto('/library/iptv-movies');
	await expect(copies.getByTestId('source-label')).toHaveText(['EN ▎HBO', 'EN ▎4K MOVIES · SD']);
	// A film offered once has no label.
	await expect(
		page.getByTestId('poster-card').filter({ hasText: 'Heat' }).getByTestId('source-label')
	).toHaveCount(0);
});
