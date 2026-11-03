import { z } from 'zod';
import type { XtreamAccount } from './threadfin';

/** Some providers turn away requests that don't look like a media player's. */
export const PROVIDER_HEADERS = { 'User-Agent': 'VLC/3.0.20 LibVLC/3.0.20' };

/** A programme in the provider's archive, as the provider lists it. */
export type ArchivedProgramme = {
	title: string;
	summary?: string;
	beginsAt: number;
	endsAt: number;
	/** Start in the provider's own time zone, `YYYY-MM-DD HH:MM:SS`, as its timeshift URL wants it. */
	start: string;
};

const flag = z.union([z.string(), z.number()]).transform((v) => String(v) === '1');
const listingsSchema = z.object({
	epg_listings: z
		.array(
			z.looseObject({
				title: z.string().default(''),
				description: z.string().nullish(),
				start: z.string(),
				start_timestamp: z.coerce.number(),
				stop_timestamp: z.coerce.number(),
				has_archive: flag.optional()
			})
		)
		.default([])
});

const accountSchema = z.object({
	user_info: z
		.looseObject({
			status: z.string().optional(),
			active_cons: z.coerce.number().optional(),
			max_connections: z.coerce.number().optional()
		})
		.optional()
});

function apiUrl(account: XtreamAccount, query: Record<string, string>) {
	const params = new URLSearchParams({
		username: account.username,
		password: account.password,
		...query
	});
	return `${account.base}/player_api.php?${params}`;
}

/** Provider errors never carry the request URL: it holds the account's password. */
export class ProviderError extends Error {
	/** `retry`: worth asking again after a pause (overload, network trouble). */
	constructor(
		message: string,
		readonly retry = false
	) {
		super(message);
		this.name = 'ProviderError';
	}
}

/** Provider API requests at a time: providers turn away bursts (with 404 or 429). */
const MAX_CONCURRENT = 2;
let active = 0;
const waiting: (() => void)[] = [];

async function slot<T>(task: () => Promise<T>): Promise<T> {
	if (active >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
	active++;
	try {
		return await task();
	} finally {
		active--;
		waiting.shift()?.();
	}
}

/** Pauses before retrying a refused request: the provider gets time to cool off. */
export const RETRY_DELAYS = [1_000, 3_000, 8_000];

/**
 * Calls the provider's player API (big listings take a while: `timeout` in ms). A few requests at
 * a time; a refused or failed request is retried after a pause.
 */
export async function api(
	account: XtreamAccount,
	query: Record<string, string>,
	timeout = 20_000,
	delays = RETRY_DELAYS
) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await slot(() => request(account, query, timeout));
		} catch (error) {
			const delay = delays[attempt];
			if (delay === undefined || !(error instanceof ProviderError) || !error.retry) throw error;
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

async function request(account: XtreamAccount, query: Record<string, string>, timeout: number) {
	let response: Response;
	try {
		response = await fetch(apiUrl(account, query), {
			headers: PROVIDER_HEADERS,
			signal: AbortSignal.timeout(timeout)
		});
	} catch {
		throw new ProviderError('The IPTV provider could not be reached', true);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		// Some providers answer an overload with 404 instead of 429.
		const retry = response.status === 404 || response.status === 429 || response.status >= 500;
		throw new ProviderError(`The IPTV provider answered ${response.status}`, retry);
	}
	return response.json().catch(() => {
		throw new ProviderError('The IPTV provider sent an unreadable answer');
	});
}

function decode(base64: string | null | undefined) {
	if (!base64) return '';
	return Buffer.from(base64, 'base64').toString('utf8').trim();
}

/** Turns the provider's guide for a stream into the programmes it has recorded and that ended. */
export function toArchive(json: unknown, now: number): ArchivedProgramme[] {
	const parsed = listingsSchema.safeParse(json);
	if (!parsed.success) return [];
	const seen = new Set<number>();
	const programmes: ArchivedProgramme[] = [];
	for (const listing of parsed.data.epg_listings) {
		const beginsAt = listing.start_timestamp * 1000;
		const endsAt = listing.stop_timestamp * 1000;
		if (!listing.has_archive || endsAt > now || endsAt <= beginsAt || seen.has(beginsAt)) continue;
		seen.add(beginsAt);
		const summary = decode(listing.description);
		programmes.push({
			title: decode(listing.title) || 'Untitled',
			summary: summary || undefined,
			beginsAt,
			endsAt,
			start: listing.start
		});
	}
	return programmes.sort((a, b) => a.beginsAt - b.beginsAt);
}

/** The recorded programmes of a stream (the provider keeps a few days). */
export async function archive(account: XtreamAccount, streamId: string, now = Date.now()) {
	return toArchive(
		await api(account, { action: 'get_simple_data_table', stream_id: streamId }),
		now
	);
}

/**
 * Whether the account has a connection to spare. Accounts often allow a single stream at a time,
 * which Live TV (through Threadfin) may be using. Unknown counts as free.
 */
export async function hasFreeConnection(account: XtreamAccount) {
	const parsed = accountSchema.safeParse(await api(account, {}));
	const info = parsed.success ? parsed.data.user_info : undefined;
	if (info?.active_cons === undefined || !info.max_connections) return true;
	return info.active_cons < info.max_connections;
}

/** Minutes recorded after a programme's scheduled end: broadcasts often run late. */
export const OVERRUN_MINUTES = 5;

/**
 * The URL of a recorded programme: the provider's archive from its start, for its length plus a
 * few minutes (no further than now). The provider sends it as one MPEG-TS file.
 */
export function timeshiftUrl(
	account: XtreamAccount,
	streamId: string,
	programme: Pick<ArchivedProgramme, 'start' | 'beginsAt' | 'endsAt'>,
	now = Date.now()
) {
	const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d):(\d\d)/.exec(programme.start);
	if (!match) throw new ProviderError('The programme has no usable start time');
	const start = `${match[1]}:${match[2]}-${match[3]}`;
	const length = Math.ceil((programme.endsAt - programme.beginsAt) / 60_000);
	const available = Math.floor((now - programme.beginsAt) / 60_000);
	const minutes = Math.max(1, Math.min(length + OVERRUN_MINUTES, available));
	const user = encodeURIComponent(account.username);
	const pass = encodeURIComponent(account.password);
	return {
		url: `${account.base}/timeshift/${user}/${pass}/${minutes}/${start}/${streamId}.ts`,
		minutes
	};
}
