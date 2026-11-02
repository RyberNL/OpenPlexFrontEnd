import { error } from '@sveltejs/kit';
import { catchupRequestSchema, ProviderBusyError, startCatchup } from '#lib/server/catchup/play.js';
import { UnavailableError } from '#lib/server/playback/start.js';
import { userPlex } from '#lib/server/plex/request.js';
import type { RequestHandler } from './$types';

/** Starts playing a recorded programme (IPTV catch-up). 409 when the provider has no stream free. */
export const POST: RequestHandler = async (event) => {
	const parsed = catchupRequestSchema.safeParse(await event.request.json().catch(() => null));
	if (!parsed.success) error(400, 'Invalid catch-up request');
	try {
		const info = await startCatchup(
			userPlex(event),
			event.locals.user!,
			event.locals.session!.idHash,
			parsed.data,
			event.request.headers.get('user-agent')
		);
		return Response.json(info);
	} catch (e) {
		if (e instanceof ProviderBusyError) {
			return Response.json({ message: e.message, code: 'provider_busy' }, { status: 409 });
		}
		if (e instanceof UnavailableError) {
			return Response.json({ message: e.message, code: 'unavailable' }, { status: 404 });
		}
		throw e;
	}
};
