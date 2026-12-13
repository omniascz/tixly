import { describe, expect, it } from 'vitest';
import { bundleDiscounts, bundleLabel } from './promo';

const seat = (seatId: string, priceMinor: number) => ({ seatId, priceMinor });

describe('akce „X za cenu Y"', () => {
  it('1+1: ze 2 míst je to levnější zdarma', () => {
    const d = bundleDiscounts([seat('a', 50000), seat('b', 30000)], 2, 1);
    expect([...d]).toEqual([['b', 30000]]);
  });

  it('4 za cenu 3 se opakuje: 8 míst = 2 nejlevnější zdarma, 7 míst = 1', () => {
    const eight = [40000, 35000, 30000, 30000, 45000, 25000, 40000, 50000].map((p, i) => seat(`s${i}`, p));
    expect([...bundleDiscounts(eight, 4, 1).values()].sort()).toEqual([25000, 30000]);
    expect(bundleDiscounts(eight.slice(0, 7), 4, 1).size).toBe(1);
  });

  it('pod velikost balíčku nic, místa za 0 Kč (doprovod) se nepočítají', () => {
    expect(bundleDiscounts([seat('a', 40000), seat('b', 40000), seat('c', 40000)], 4, 1).size).toBe(0);
    const withCompanion = [seat('a', 40000), seat('b', 40000), seat('c', 40000), seat('d', 0)];
    expect(bundleDiscounts(withCompanion, 4, 1).size).toBe(0);
  });

  it('shodné ceny: výsledek nezávisí na pořadí míst', () => {
    const a = bundleDiscounts([seat('z', 30000), seat('a', 30000)], 2, 1);
    const b = bundleDiscounts([seat('a', 30000), seat('z', 30000)], 2, 1);
    expect([...a]).toEqual([...b]);
  });

  it('popis', () => {
    expect(bundleLabel(2, 1)).toBe('2 za cenu 1');
    expect(bundleLabel(4, 1)).toBe('4 za cenu 3');
  });
});
