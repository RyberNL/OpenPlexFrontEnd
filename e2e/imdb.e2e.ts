import { expect, test } from './support/test';
import { signInAs } from './support/auth';
import { e2eDb, mapToPlexOwner, seedUser } from './support/db';

function offerCategories(selection: { movie: string[]; series: string[] } | null) {
	const db = e2eDb();
	db.prepare("DELETE FROM app_settings WHERE key IN ('iptv.categories', 'tmdb.keyEnc')").run();
	db.prepare('DELETE FROM iptv_imdb').run();
	if (selection) {
		db.prepare("INSERT INTO app_settings (key, value) VALUES ('iptv.categories', ?)").run(
			JSON.stringify(selection)
		);
	}
	db.close();
}

test.beforeEach(async ({ context }) => {
	test.skip(!test.info().project.name.endsWith('desktop'), 'One viewport per engine is enough');
	offerCategories({ movie: ['10', '11'], series: ['30'] });
	const user = await seedUser({ role: 'admin' });
	mapToPlexOwner(user.id);
	await signInAs(context, user.id);
});
test.afterEach(() => offerCategories(null));

const posterTitles = (page: import('@playwright/test').Page) =>
	page.getByTestId('poster-card').locator('p.font-medium').allTextContents();

test('Plex posters show their IMDb rating, and a library sorts by it either way', async ({
	page
}) => {
	// The ratings file is fetched shortly after the app starts.
	await expect(async () => {
		await page.goto('/library/1?sort=imdb');
		await expect(page.getByTestId('imdb-badge').first()).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 30_000 });
	const badges = await page.getByTestId('imdb-badge').allTextContents();
	const values = badges.map((b) => Number(b.replace('IMDb ', '')));
	expect(values.length).toBeGreaterThan(3);
	expect(values).toEqual([...values].sort((a, b) => b - a));
	await expect(page.getByLabel('Order')).toHaveValue('desc');
	await expect(page.getByLabel('Order').locator('option:checked')).toHaveText('High → low');

	await page.getByLabel('Order').selectOption('asc');
	await expect(page).toHaveURL(/sort=imdb.*dir=asc/);
	await expect(async () => {
		const low = (await page.getByTestId('imdb-badge').allTextContents()).map((b) =>
			Number(b.replace('IMDb ', ''))
		);
		expect(low).toEqual([...low].sort((a, b) => a - b));
		expect(low[0]).toBeLessThan(values[0]);
	}).toPass();
});

test('titles sort Z → A, and another sort starts in its own direction', async ({ page }) => {
	await page.goto('/library/1');
	const az = await posterTitles(page);
	await page.getByLabel('Order').selectOption({ label: 'Z → A' });
	await expect(page).toHaveURL(/dir=desc/);
	await expect.poll(async () => (await posterTitles(page))[0]).not.toBe(az[0]);
	const za = await posterTitles(page);
	expect(za[0].localeCompare(za[za.length - 1])).toBeGreaterThan(0);

	await page.getByLabel('Sort', { exact: true }).selectOption({ label: 'Date added' });
	await expect(page).toHaveURL(/sort=added/);
	await expect(page.getByLabel('Order').locator('option:checked')).toHaveText('Newest first');
});

test('with a TMDB key, IPTV titles get IMDb ratings, and sort by them', async ({ page }) => {
	await page.goto('/admin/iptv');
	await page.getByLabel('TMDB API key').fill('wrong-key-0123456789abcdef');
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByText('TMDB does not accept this key.')).toBeVisible();
	await page.getByLabel('TMDB API key').fill('e2e-tmdb-key-0123456789');
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByText(/Key saved/)).toBeVisible();

	// Matching runs in the background: Zwartboek by title, De Tweeling by title without its year.
	await expect(async () => {
		await page.goto('/library/iptv-movies?sort=imdb');
		expect(await posterTitles(page)).toEqual(['Zwartboek', 'De Tweeling', 'Soldaat van Oranje']);
	}).toPass({ timeout: 30_000 });
	await expect(page.getByTestId('imdb-badge')).toHaveText(['IMDb 7.8', 'IMDb 6.9']);
	await page.getByLabel('Order').selectOption('asc');
	await expect
		.poll(() => posterTitles(page))
		.toEqual(['De Tweeling', 'Zwartboek', 'Soldaat van Oranje']);

	// TMDB's release dates sort the titles (De Tweeling 2002, Zwartboek 2006), with the year in
	// a title's name where TMDB has none (Soldaat van Oranje - 1977).
	await page.goto('/library/iptv-movies?sort=released&dir=asc');
	expect(await posterTitles(page)).toEqual(['Soldaat van Oranje', 'De Tweeling', 'Zwartboek']);

	// The details page shows TMDB's cast, with their roles, and its tagline.
	await page.goto('/item/iptv-m5002');
	const cast = page.getByRole('list', { name: 'Cast' });
	await expect(cast).toContainText('Carice van Houten');
	await expect(cast).toContainText('Rachel Stein');
	await expect(page.getByText('Oorlog kent geen helden')).toBeVisible();

	await page.goto('/item/iptv-s6001');
	await expect(page.getByText('IMDb 8.1')).toBeVisible();
	await expect(page.getByText('10 January 2022')).toBeVisible();
	await page.goto('/admin/iptv');
	await expect(page.getByTestId('imdb-status')).toContainText('IPTV titles matched: 3 of 4');
});
