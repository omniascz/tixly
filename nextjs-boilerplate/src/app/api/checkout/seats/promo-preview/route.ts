/**
 * POST /api/checkout/seats/promo-preview — náhled slevového kódu v košíku u nákupu míst.
 *
 * Body: { eventId, seatHoldToken, items: [{ seatId, categoryId }], promoCode }
 * Počítá stejnými funkcemi jako /api/checkout/seats (priceSeats + applyPromo), jen v transakci,
 * která se vždy vrátí (ROLLBACK) — použití kódu se nezapočítá a místa se nezmění.
 * Kontrolu „max. použití na osobu" náhled nedělá (kupce ještě neznáme); tu udělá až objednávka.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withDbOverload } from '@/lib/db/overload';
import { db, runWithServiceContext } from '@/lib/db/rls-pool';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit/per-tenant';
import { clientIp } from '@/lib/security/client-ip';
import { CategoryRuleError, priceSeats } from '@/lib/theatre/categories';
import { applyPromo, PromoError } from '@/lib/theatre/promo';

export const dynamic = 'force-dynamic';

const schema = z.object({
  eventId: z.string().uuid(),
  seatHoldToken: z.string().uuid(),
  items: z.array(z.object({ seatId: z.string().uuid(), categoryId: z.string().uuid() })).min(1).max(10),
  promoCode: z.string().trim().min(1).max(40),
});

export async function POST(req: NextRequest): Promise<Response> {
  return withDbOverload(() => runWithServiceContext(async () => {
    // zkoušení kódů naslepo: stejný limit jako jiné veřejné ověřování kódů
    const rl = rateLimitResponse(await checkRateLimit(`promo-preview:ip:${clientIp(req)}`, { limit: 30, windowMs: 10 * 60 * 1000 }), 'promo-preview');
    if (rl) return rl;
    const parsed = schema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: 'VALIDATION_FAILED', issues: parsed.error.issues }, { status: 422 });
    const input = parsed.data;
    if (new Set(input.items.map((i) => i.seatId)).size !== input.items.length) {
      return NextResponse.json({ error: 'DUPLICATE_SEAT' }, { status: 422 });
    }
    const ev = (await db().query<{ promoter_id: string }>(
      `SELECT promoter_id FROM catalog.events WHERE id = $1 AND status = 'published'`, [input.eventId],
    )).rows[0];
    if (!ev) return NextResponse.json({ error: 'EVENT_NOT_FOUND' }, { status: 404 });

    const client = await db().connect();
    try {
      await client.query('BEGIN');
      const seats = (await client.query<{ id: string; ticket_type_id: string }>(
        `SELECT id, ticket_type_id FROM catalog.event_seats
          WHERE event_id = $1 AND id = ANY($2::uuid[]) AND status = 'held' AND notes = $3 AND hold_until > now()
          ORDER BY id`,
        [input.eventId, input.items.map((i) => i.seatId), input.seatHoldToken],
      )).rows;
      if (seats.length !== input.items.length) {
        return NextResponse.json({ error: 'SEAT_HOLD_INVALID', message: 'Vybraná místa už nejsou podržená — vyberte je prosím znovu.' }, { status: 409 });
      }
      const priced = await priceSeats(client, input.eventId, seats, input.items);
      const p = await applyPromo(client, { code: input.promoCode, eventId: input.eventId, promoterId: ev.promoter_id, userId: null, seats: priced });
      const subtotal = priced.reduce((a, s) => a + s.priceMinor, 0);
      return NextResponse.json({
        label: p.label,
        subtotalMinor: subtotal,
        discountMinor: p.discountMinor,
        totalBeforeFeeMinor: subtotal - p.discountMinor,
        seats: priced.map((s) => ({ seatId: s.seatId, discountMinor: p.discountBySeat.get(s.seatId) ?? 0 })),
      });
    } catch (err) {
      if (err instanceof CategoryRuleError || err instanceof PromoError) {
        return NextResponse.json({ error: err.code, message: err.message }, { status: 422 });
      }
      throw err;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }));
}
