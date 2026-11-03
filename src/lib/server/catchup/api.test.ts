import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, ProviderError } from './xtream';

let server: http.Server;
let base = '';
let refusals = 0;
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
	server = http.createServer((req, res) => {
		const action = new URL(req.url!, 'http://x').searchParams.get('action');
		if (action === 'flaky' && refusals > 0) {
			refusals--;
			res.writeHead(404);
			return res.end();
		}
		if (action === 'denied') {
			res.writeHead(401);
			return res.end();
		}
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		setTimeout(() => {
			inFlight--;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: action }));
		}, 30);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

const account = () => ({ base, username: 'u', password: 'p' });
const fast = [5, 5, 5];

describe('provider API', () => {
	it('retries a request the provider turned away (overloaded providers answer 404)', async () => {
		refusals = 2;
		expect(await api(account(), { action: 'flaky' }, 5000, fast)).toEqual({ ok: 'flaky' });
		refusals = 9;
		await expect(api(account(), { action: 'flaky' }, 5000, fast)).rejects.toThrow('answered 404');
	});

	it('does not retry what retrying cannot fix', async () => {
		const error = await api(account(), { action: 'denied' }, 5000, fast).catch((e) => e);
		expect(error).toBeInstanceOf(ProviderError);
		expect(error.retry).toBe(false);
	});

	it('sends at most two requests at a time', async () => {
		maxInFlight = 0;
		const answers = await Promise.all(
			Array.from({ length: 8 }, (_, i) => api(account(), { action: `a${i}` }, 5000, fast))
		);
		expect(answers).toHaveLength(8);
		expect(maxInFlight).toBe(2);
	});
});
