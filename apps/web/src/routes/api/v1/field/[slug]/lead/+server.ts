import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authenticateDevice } from '#lib/server/field/device.ts';
import { leadRequest } from '#lib/server/field/lead.ts';

const STATUS = { invalid: 400, not_lead: 403, hq: 403, gone: 404, changed: 409 } as const;

/** `{request: <JWS>}`: a station lead decides a conflict or corrects a score. Answers LeadAnswer, or 503 while the phone's last request is under way. */
export const POST: RequestHandler = async ({ request, params }) => {
	const ctx = await authenticateDevice(request, params.slug);
	if (ctx.expired) return json({ message: 'grant_expired: Behörigheten har gått ut' }, { status: 401 });
	if (ctx.revoked || ctx.superseded) return json({ message: 'grant_revoked: Telefonen är frånkopplad' }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { request?: unknown } | null;
	const answer =
		typeof body?.request === 'string' && body.request.length <= 8192
			? await leadRequest(ctx, body.request)
			: { ok: false as const, code: 'invalid' as const, message: 'Ogiltig begäran' };
	if (!answer) return json({ message: 'Upptaget, försök igen strax' }, { status: 503, headers: { 'retry-after': '2', 'cache-control': 'no-store' } });
	return json(answer, { status: answer.ok ? 200 : STATUS[answer.code], headers: { 'cache-control': 'no-store' } });
};
