import type { DB } from '../db';
import { cached, peek } from './cache';
import { probe, type Probe } from './transcode';

/**
 * What ffprobe found in a title's file, kept (files don't change): playing it again starts sooner,
 * and pages show its quality, audio and subtitles without asking the provider.
 */
const probeKey = (id: string) => `probe:${id}`;

const isProbe = (value: unknown): value is Probe =>
	!!value &&
	typeof value === 'object' &&
	Array.isArray((value as Probe).audio) &&
	Array.isArray((value as Probe).subtitles);

/** The stored probe of a title, if it was probed before. */
export function storedProbe(db: DB, id: string): Probe | null {
	const value = peek(db, probeKey(id))?.value;
	return isProbe(value) ? value : null;
}

/** The title's probe: stored, else probed now (one provider request) and stored. */
export async function probeOf(db: DB, id: string, url: string, ffprobe?: string) {
	const entry = await cached(db, probeKey(id), () => probe(url, ffprobe), { usable: isProbe });
	return entry.value as Probe;
}

/** "4K", "1080p", "720p" or "SD" for a picture this high. */
export function resolutionOf(height?: number) {
	if (!height) return undefined;
	return height >= 2000 ? '4K' : height >= 1000 ? '1080p' : height >= 700 ? '720p' : 'SD';
}

/** A short quality label for a probed file: "1080p HEVC", "4K", "720p". */
export function qualityOf(info: Probe | null) {
	const v = info?.video;
	if (!v) return undefined;
	const codec = /^(hevc|h265)$/i.test(v.codec) ? 'HEVC' : undefined;
	return [resolutionOf(v.height), codec].filter(Boolean).join(' ') || undefined;
}
