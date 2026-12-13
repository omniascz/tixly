// @vitest-environment node
/**
 * Akce „X za cenu Y" (1+1, 4 za cenu 3) — slevový kód typu bogo.
 *
 * Očekávané:
 *   - pořadatel založí kód „4 za cenu 3" přes admin API; nesmyslné nastavení (zaplatí 0) se odmítne;
 *   - náhled v košíku spočítá slevu stejně jako objednávka a použití kódu NEzapočítá;
 *   - nákup míst: zdarma jsou nejlevnější místa, opakuje se (8 míst = 2 zdarma), pod 4 místa kód neplatí;
 *   - nákup bez míst (/api/checkout): 8 vstupenek = 2 zdarma, pod 4 kusy chyba, ne tichá plná cena;
 *     kód jiného pořadatele ani kód omezený na jiný termín / zónu neplatí (dřív platil kdekoli).
 * Běží jen s FIX_E2E=1 (izolovaná DB z migrací, role tixly_app).
 */
import { randomUUID } from 'crypto';
import type { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalClone, hasLocalDb, type LocalClone } from './helpers/local-fixture';
import { throughMiddleware } from './helpers/through-middleware';

const run = describe.skipIf(!hasLocalDb);
type H = (r: NextRequest, ctx?: unknown) => Promise<Response>;

run('Akce X za cenu Y', () => {
  let clone: LocalClone;
  let c: Awaited<ReturnType<LocalClone['seed']['chain']>>;
  let tok: string;
  let zoneB = '';
  let plne = '';
  let code = '';
  const seat: Record<string, string> = {};

  const ip = () => `198.51.160.${Math.floor(Math.random() * 250) + 1}`;
  const parse = async (r: Response) => {
    const text = await r.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  };
  const admin = async (method: string, url: string, mod: () => Promise<Record<string, unknown>>, body?: unknown, ctx: unknown = {}) => {
    const m = await mod();
    return parse(await throughMiddleware(new Request(`http://localhost${url}`, {
      method, headers: { 'content-type': 'application/json', origin: 'http://localhost', authorization: `Bearer ${tok}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), m[method] as H, ctx));
  };
  async function hold(ids: string[]) {
    const { POST } = await import('@/app/api/events/[id]/seats/hold/route');
    const r = await (POST as unknown as H)(new Request(`http://localhost/api/events/${c.eventId}/seats/hold`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() }, body: JSON.stringify({ seatIds: ids }),
    }) as unknown as NextRequest, { params: Promise.resolve({ id: c.eventId }) });
    const j = await r.json() as { holdToken: string };
    expect(r.status, JSON.stringify(j)).toBe(200);
    return j.holdToken;
  }
  const items = (keys: string[]) => keys.map((k) => ({ seatId: seat[k], categoryId: plne }));
  async function preview(token: string, keys: string[]) {
    const { POST } = await import('@/app/api/checkout/seats/promo-preview/route');
    return parse(await (POST as unknown as H)(new Request('http://localhost/api/checkout/seats/promo-preview', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
      body: JSON.stringify({ eventId: c.eventId, seatHoldToken: token, items: items(keys), promoCode: code }),
    }) as unknown as NextRequest));
  }
  async function buy(token: string, keys: string[]) {
    const { POST } = await import('@/app/api/checkout/seats/route');
    return parse(await (POST as unknown as H)(new Request('http://localhost/api/checkout/seats', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
      body: JSON.stringify({ eventId: c.eventId, seatHoldToken: token, items: items(keys), buyerEmail: `xy-${randomUUID().slice(0, 6)}@tixly.test`, buyerName: 'Kupec Akce', promoCode: code }),
    }) as unknown as NextRequest));
  }
  const uses = async (cd: string) => (await clone.pool.query<{ n: number }>(`SELECT uses_count n FROM marketing.promo_codes WHERE code=$1`, [cd])).rows[0].n;

  beforeAll(async () => {
    clone = await createLocalClone();
    c = await clone.seed.chain({ totalQty: 10, remainingQty: 10, basePrice: 50000 });
    await clone.pool.query(`UPDATE catalog.ticket_types SET is_seated = true, zone = 'Zóna A', name = 'Zóna A' WHERE id=$1`, [c.ticketTypeId]);
    zoneB = (await clone.pool.query<{ id: string }>(
      `INSERT INTO catalog.ticket_types (event_id, name, kind, base_price, total_qty, remaining_qty, visibility, vat_rate_code, zone, is_seated)
       VALUES ($1,'Zóna B','standing',30000,10,10,'public','CZ_REDUCED','Zóna B', true) RETURNING id`, [c.eventId])).rows[0].id;
    for (const [zone, tt] of [['A', c.ticketTypeId], ['B', zoneB]] as const) {
      for (let n = 1; n <= 10; n++) {
        seat[`${zone}${n}`] = (await clone.pool.query<{ id: string }>(
          `INSERT INTO catalog.event_seats (event_id, ticket_type_id, sector, row, seat_number, x_coord, y_coord, status, price_zone)
           VALUES ($1,$2,'Přízemí',$3,$4,$5,10,'available',$6) RETURNING id`, [c.eventId, tt, zone, String(n), n * 20, `Zóna ${zone}`])).rows[0].id;
      }
    }
    const { signAccessToken } = await import('@/lib/auth');
    const email = (await clone.pool.query(`SELECT email FROM identity.users WHERE id=$1`, [c.adminUserId])).rows[0].email;
    tok = await signAccessToken({ id: c.adminUserId, email, name: 'U' } as never, {
      isPlatformAdmin: false, promoterMemberships: [{ promoterId: c.promoterId, slug: 'x', name: 'x', status: 'active', role: 'owner' }],
    } as never);
    const t = await admin('POST', `/api/admin/events/${c.eventId}/categories`, () => import('@/app/api/admin/events/[id]/categories/route'),
      { applyTemplate: true }, { params: Promise.resolve({ id: c.eventId }) });
    expect(t.status, t.text).toBe(201);
    plne = (t.json.categories as Array<{ id: string; code: string }>).find((x) => x.code === 'plne')!.id;
  }, 120_000);
  afterAll(async () => { await clone?.cleanup(); }, 60_000);

  it('admin založí „4 za cenu 3"; nesmyslné nastavení odmítne; seznam ukazuje velikost balíčku', async () => {
    const mk = (body: Record<string, unknown>) => admin('POST', '/api/admin/promo-codes', () => import('@/app/api/admin/promo-codes/route'), body);
    code = `CTYRI${randomUUID().slice(0, 4)}`.toUpperCase();
    const ok = await mk({ code, type: 'bogo', bundleSize: 4, discountValue: 1, applicableEventIds: [c.eventId] });
    expect(ok.status, ok.text).toBe(201);
    expect((await mk({ code: `ZDARMA${randomUUID().slice(0, 4)}`.toUpperCase(), type: 'bogo', bundleSize: 2, discountValue: 2 })).status).toBe(422);
    expect((await mk({ code: `BEZX${randomUUID().slice(0, 4)}`.toUpperCase(), type: 'bogo', discountValue: 1 })).status).toBe(422);
    // procentní kód dál funguje a dostane min_quantity 1 (sloupec NOT NULL)
    const pct = `PCT${randomUUID().slice(0, 4)}`.toUpperCase();
    expect((await mk({ code: pct, type: 'percentage', discountValue: 10 })).status).toBe(201);
    expect((await clone.pool.query(`SELECT min_quantity FROM marketing.promo_codes WHERE code=$1`, [pct])).rows[0].min_quantity).toBe(1);
    const list = await admin('GET', '/api/admin/promo-codes', () => import('@/app/api/admin/promo-codes/route'));
    const row = (list.json.codes as Array<{ code: string; type: string; bundleSize: number | null; discountValue: number }>).find((x) => x.code === code);
    expect(row).toMatchObject({ type: 'bogo', bundleSize: 4, discountValue: 1 });
  });

  it('4 místa (3× zóna A 500 Kč, 1× zóna B 300 Kč): náhled = objednávka, zdarma to levnější, náhled kód nespotřebuje', async () => {
    const keys = ['A1', 'A2', 'A3', 'B1'];
    const token = await hold(keys.map((k) => seat[k]));
    const p = await preview(token, keys);
    expect(p.status, p.text).toBe(200);
    expect(p.json).toMatchObject({ label: '4 za cenu 3', subtotalMinor: 180000, discountMinor: 30000, totalBeforeFeeMinor: 150000 });
    expect(await uses(code)).toBe(0);
    const r = await buy(token, keys);
    expect(r.status, r.text).toBe(200);
    expect(r.json.totalAmount).toBe(150000);
    const rows = (await clone.pool.query(
      `SELECT es.row || es.seat_number AS s, oi.unit_price FROM orders.order_items oi JOIN catalog.event_seats es ON es.id = oi.seat_id
        WHERE oi.order_id=$1 ORDER BY 1`, [r.json.orderId])).rows;
    expect(rows.map((x) => [x.s, x.unit_price])).toEqual([['A1', 50000], ['A2', 50000], ['A3', 50000], ['B1', 0]]);
    const o = (await clone.pool.query(`SELECT discount_halire FROM orders.orders WHERE id=$1`, [r.json.orderId])).rows[0];
    expect(Number(o.discount_halire)).toBe(30000);
    expect(await uses(code)).toBe(1);
  });

  it('8 míst = 2 zdarma (opakuje se); 3 místa = kód neplatí', async () => {
    const keys = ['A4', 'A5', 'A6', 'A7', 'B2', 'B3', 'B4', 'B5'];
    const r = await buy(await hold(keys.map((k) => seat[k])), keys);
    expect(r.status, r.text).toBe(200);
    expect(r.json.totalAmount).toBe(4 * 50000 + 4 * 30000 - 2 * 30000);
    const three = ['A8', 'A9', 'A10'];
    const t = await hold(three.map((k) => seat[k]));
    const p = await preview(t, three);
    expect(p.status).toBe(422);
    expect(p.json.error).toBe('PROMO_CODE_MIN_QUANTITY');
    const b = await buy(t, three);
    expect(b.status).toBe(422);
    expect(b.json.error).toBe('PROMO_CODE_MIN_QUANTITY');
  });

  it('nákup bez míst: 8 vstupenek = 2 zdarma; 3 vstupenky = chyba, ne plná cena se spotřebovaným kódem', async () => {
    const ga = await clone.seed.chain({ totalQty: 50, remainingQty: 50, basePrice: 20000 });
    const gaCode = `GA4ZA3${randomUUID().slice(0, 4)}`.toUpperCase();
    await clone.pool.query(
      `INSERT INTO marketing.promo_codes (code, type, discount_value, min_quantity, created_by_organizer_id, active) VALUES ($1,'bogo',1,4,$2,true)`,
      [gaCode, ga.promoterId]);
    const { POST } = await import('@/app/api/checkout/route');
    const go = async (quantity: number) => parse(await (POST as unknown as H)(new Request('http://localhost/api/checkout', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
      body: JSON.stringify({ eventId: ga.eventId, ticketTypeId: ga.ticketTypeId, quantity, buyerEmail: `ga-${randomUUID().slice(0, 6)}@tixly.test`, buyerName: 'GA Kupec', promoCode: gaCode }),
    }) as unknown as NextRequest));
    const r = await go(8);
    expect(r.status, r.text).toBe(200);
    const o = (await clone.pool.query(`SELECT discount_halire FROM orders.orders WHERE id=$1`, [r.json.orderId])).rows[0];
    expect(Number(o.discount_halire)).toBe(2 * 20000);
    const f = await go(3);
    expect(f.status).toBe(422);
    expect(f.json.error).toBe('PROMO_CODE_MIN_QUANTITY');
    expect(await uses(gaCode)).toBe(1);
  });

  it('nákup bez míst: cizí kód a kód omezený na jiný termín / zónu neplatí, vlastní kód ano', async () => {
    const ga = await clone.seed.chain({ totalQty: 50, remainingQty: 50, basePrice: 20000 });
    const mkCode = async (owner: string, extra: { events?: string[]; types?: string[] } = {}) => {
      const cd = `GAP${randomUUID().slice(0, 6)}`.toUpperCase();
      await clone.pool.query(
        `INSERT INTO marketing.promo_codes (code, type, discount_value, created_by_organizer_id, active, applicable_event_ids, applicable_ticket_type_ids)
         VALUES ($1,'percentage',50,$2,true,$3,$4)`, [cd, owner, extra.events ?? null, extra.types ?? null]);
      return cd;
    };
    const { POST } = await import('@/app/api/checkout/route');
    const go = async (cd: string) => parse(await (POST as unknown as H)(new Request('http://localhost/api/checkout', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
      body: JSON.stringify({ eventId: ga.eventId, ticketTypeId: ga.ticketTypeId, quantity: 1, buyerEmail: `gp-${randomUUID().slice(0, 6)}@tixly.test`, buyerName: 'GA Kupec', promoCode: cd }),
    }) as unknown as NextRequest));
    const foreign = await mkCode(c.promoterId); // kód pořadatele divadla, akce `ga` patří jinému
    const otherTerm = await mkCode(ga.promoterId, { events: [c.eventId] });
    const otherZone = await mkCode(ga.promoterId, { types: [zoneB] });
    const own = await mkCode(ga.promoterId, { events: [ga.eventId], types: [ga.ticketTypeId] });
    for (const [cd, err] of [[foreign, 'PROMO_CODE_INVALID'], [otherTerm, 'PROMO_CODE_INVALID'], [otherZone, 'PROMO_CODE_NOT_APPLICABLE']] as const) {
      const r = await go(cd);
      expect(r.status, `${cd} ${r.text}`).toBe(422);
      expect(r.json.error).toBe(err);
      expect(await uses(cd)).toBe(0);
    }
    const ok = await go(own);
    expect(ok.status, ok.text).toBe(200);
    const o = (await clone.pool.query(`SELECT discount_halire FROM orders.orders WHERE id=$1`, [ok.json.orderId])).rows[0];
    expect(Number(o.discount_halire)).toBe(10000);
  });
});
