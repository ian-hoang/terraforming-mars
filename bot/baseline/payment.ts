import {Payment} from '@/common/inputs/Payment';
import {PublicPlayerModel} from '@/common/models/PlayerModel';

export type PayWith = {
  steel?: boolean;
  titanium?: boolean;
  heat?: boolean;
};

/*
 * Builds a payment covering `cost`, spending the specialised resources first (steel, titanium), then M€,
 * then heat. Returns undefined when the player can't cover it.
 */
export function buildPayment(cost: number, payWith: PayWith, me: PublicPlayerModel): Payment | undefined {
  const payment: Payment = {...Payment.EMPTY};
  let covered = 0;

  const metals: Array<['steel' | 'titanium', number, number]> = [];
  if (payWith.titanium) {
    metals.push(['titanium', me.titaniumValue, me.titanium]);
  }
  if (payWith.steel) {
    metals.push(['steel', me.steelValue, me.steel]);
  }
  // Use whole units without overpaying.
  for (const [res, rate, have] of metals) {
    const use = Math.min(have, Math.floor((cost - covered) / rate));
    payment[res] = use;
    covered += use * rate;
  }
  // If M€ can't cover the gap, overpay with one more unit of metal.
  for (const [res, rate, have] of metals) {
    if (cost - covered > me.megacredits && payment[res] < have) {
      payment[res]++;
      covered += rate;
    }
  }
  const mc = Math.min(me.megacredits, Math.max(0, cost - covered));
  payment.megacredits = mc;
  covered += mc;
  if (covered < cost && payWith.heat) {
    const heat = Math.min(me.heat, cost - covered);
    payment.heat = heat;
    covered += heat;
  }
  return covered >= cost ? payment : undefined;
}
