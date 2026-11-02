import fs from 'node:fs';
import path from 'node:path';
import { E2E_DATA_DIR } from '../playwright.config';
import { expect, test, type Page } from './support/test';
import { signInAs } from './support/auth';
import { mapToPlexOwner, seedUser } from './support/db';
import { castLoads, fakeChromecast } from './support/cast';
import { fakePms, fakeTimeshifts } from './support/fake-pms';

test.beforeEach(async ({ context }) => {
	test.skip(!test.info().project.name.endsWith('desktop'), 'One viewport per engine is enough');
	await fakePms('provider-free');
	const user = await seedUser();
	mapToPlexOwner(user.id);
	await signInAs(context, user.id);
});
test.afterEach(() => fakePms('provider-free'));

/** Waits until the video's time advances (muted, so autoplay rules don't stop it). */
async function waitUntilPlaying(page: Page) {
	const video = page.getByTestId('video');
	let last = -1;
	await expect
		.poll(
			async () => {
				const t = await video.evaluate((v: HTMLVideoElement) => {
					if (v.paused && v.readyState >= 1) {
						v.muted = true;
						void v.play().catch(() => {});
					}
					return v.currentTime;
				});
				const advancing = last >= 0 && t > last;
				last = t;
				return advancing;
			},
			{ timeout: 20_000, intervals: [250, 500, 500, 1000] }
		)
		.toBe(true);
}

/** Catch-up downloads on disk. */
const downloads = () => {
	try {
		return fs.readdirSync(path.join(E2E_DATA_DIR, 'catchup'));
	} catch {
		return [];
	}
};

test('Watch again lists the recorded programmes of a channel by day and plays one', async ({
	page
}) => {
	await page.goto('/live');
	await page
		.getByRole('navigation', { name: 'Live TV sections' })
		.getByRole('link', { name: 'Watch again' })
		.click();
	await expect(page).toHaveURL('/live/watch-again');

	// Only channels whose provider stream keeps recordings (not Golf Channel, nor unmapped ones).
	const channels = page.getByRole('navigation', { name: 'Channel' }).getByRole('link');
	await expect(channels).toHaveText([/NPO 1 HD/, /NPO 2 HD/]);
	await expect(channels.first()).toHaveAttribute('aria-current', 'page');
	const days = page.getByRole('group', { name: 'Day' }).getByRole('button');
	expect(await days.count()).toBeGreaterThanOrEqual(2);
	await expect(days.first()).toHaveAttribute('aria-pressed', 'true');

	await channels.nth(1).click();
	await expect(page).toHaveURL('/live/watch-again?channel=1033');
	await expect(page.getByTestId('recording').first()).toContainText(/Zembla|Andere Tijden/);

	const earlier = downloads();
	await page.getByTestId('recording').first().click();
	await expect(page).toHaveURL(/\/watch\/catchup\/1033-\d+$/);
	await waitUntilPlaying(page);
	await expect(page.getByTestId('catchup-title')).toHaveText(/Zembla|Andere Tijden/);
	const requested = (await fakeTimeshifts()).at(-1);
	expect(requested).toMatchObject({ stream: '9002', minutes: 35 });
	expect(requested?.start).toMatch(/^\d{4}-\d\d-\d\d:\d\d-\d\d$/);

	// The whole (30 s) recording is fetched and playable, so the player can skip ahead.
	await expect(page.getByTestId('fetching')).toBeHidden({ timeout: 15_000 });
	await expect(page.getByTestId('duration')).toHaveText('0:30');
	await page.getByTestId('video').evaluate((v: HTMLVideoElement) => v.pause());
	const before = await page.getByTestId('video').evaluate((v: HTMLVideoElement) => v.currentTime);
	await page.keyboard.press('ArrowRight');
	await expect
		.poll(() => page.getByTestId('video').evaluate((v: HTMLVideoElement) => v.currentTime))
		.toBeGreaterThanOrEqual(before + 9);
	const mine = downloads().filter((d) => !earlier.includes(d));
	expect(mine).toHaveLength(1);

	// Leaving ends the playback and deletes its download.
	await page.getByRole('button', { name: 'Back' }).click();
	await expect(page).toHaveURL('/live/watch-again?channel=1033');
	await expect.poll(downloads).not.toContain(mine[0]);
});

test('search finds recorded programmes to watch again', async ({ page }) => {
	await page.goto('/search?q=een%20tegen');
	const section = page.getByRole('region', { name: 'Watch again' });
	await expect(section.getByTestId('recording').first()).toContainText('Één tegen 100');
	await expect(section.getByTestId('recording').first()).toContainText('NPO 1 HD');
	// A long description is cut to two lines, so rows stay compact.
	const summary = section.getByTestId('recording-summary').first();
	const { height, line } = await summary.evaluate((el) => ({
		height: el.getBoundingClientRect().height,
		line: parseFloat(getComputedStyle(el).lineHeight)
	}));
	expect(height).toBeLessThanOrEqual(2 * line + 1);
	await section.getByTestId('recording').first().click();
	await expect(page).toHaveURL(/\/watch\/catchup\/1032-\d+$/);
	await waitUntilPlaying(page);
});

test('while the provider stream is in use, the player says so; Try again plays once it is free', async ({
	page
}) => {
	await page.goto('/live/watch-again');
	const href = await page.getByTestId('recording').first().getAttribute('href');
	await fakePms('provider-busy');
	await page.goto(href!);
	await expect(page.getByTestId('catchup-error')).toContainText('no more streams');
	await expect(page.getByText(/plays one stream at a time/)).toBeVisible();

	await fakePms('provider-free');
	await page.getByRole('button', { name: 'Try again' }).click();
	await waitUntilPlaying(page);
});

test('a recording that is gone, or of a channel without recordings, is not found', async ({
	page
}) => {
	const now = Math.floor(Date.now() / 1000);
	for (const id of [`1032-${now - 30 * 86_400}`, `1000-${now - 3600}`, 'nonsense']) {
		const response = await page.goto(`/watch/catchup/${id}`);
		expect(response?.status()).toBe(404);
	}
	const play = await page.request.post('/api/catchup/play', {
		data: { recording: `1000-${now - 3600}`, deviceId: 'e2e-device-0001' },
		headers: { origin: 'http://localhost:4173' }
	});
	expect(play.status()).toBe(404);
});

test('a recording can be cast: the TV fetches it without the session, from where it was', async ({
	page,
	playwright
}) => {
	test.skip(!test.info().project.name.startsWith('chromium'), 'Chromecast is Chrome-only');
	await fakeChromecast(page);
	await page.goto('/live/watch-again');
	await page.getByTestId('recording').first().click();
	await waitUntilPlaying(page);

	await page.getByRole('button', { name: 'Cast' }).click();
	await expect.poll(async () => (await castLoads(page)).length).toBe(1);
	const [load] = await castLoads(page);
	expect(load).toMatchObject({ contentType: 'application/x-mpegurl', streamType: 'BUFFERED' });
	expect(load.url).toMatch(/\/stream\/cast_[\w-]+\/master\.m3u8$/);
	expect(load.currentTime).toBeGreaterThan(0);
	await expect(page.getByTestId('casting')).toHaveText('Playing on Living Room TV');

	// The TV has no session cookie: the cast URL alone gives the playlist and its segments.
	const tv = await playwright.request.newContext();
	const playlist = await (await tv.get(load.url)).text();
	const segment = playlist.split('\n').find((line) => line.includes('/hls/iptv/'));
	expect(segment).toMatch(/^\/stream\/cast_[\w-]+\/hls\/iptv\/s00000\.ts$/);
	const response = await tv.get(new URL(segment!, load.url).href);
	expect(response.status()).toBe(200);
	expect(response.headers()['content-type']).toBe('video/mp2t');
	await tv.dispose();
});
