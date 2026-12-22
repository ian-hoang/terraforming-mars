import {DEFAULT_PAYMENT_VALUES, Payment} from '@/common/inputs/Payment';
import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {FLOATERS_VALUE, GRAPHENE_VALUE, MICROBES_VALUE} from '@/common/constants';

export type PayWith = {
  steel?: boolean;
  titanium?: boolean;
  heat?: boolean;
  /* Microbes the server lets this payment use (Psychrophiles, for plant cards). */
  microbes?: number;
  /* Floaters the server lets this payment use (Dirigibles, for Venus cards). */
  floaters?: number;
  /* Graphene the server lets this payment use (Carbon Nanosystems, for space and city cards). */
  graphene?: number;
  /* Asteroids the server lets this payment use (Kuiper Cooperative, for the asteroid and aquifer standard projects). */
  kuiperAsteroids?: number;
  /* Science resources the server lets this payment use (Spire, for standard projects). */
  spireScience?: number;
};

/* What a player can pay with. */
export type Purse = Pick<PublicPlayerModel, 'megacredits' | 'heat' | 'steel' | 'titanium' | 'steelValue' | 'titaniumValue'>;

/*
 * Builds a payment covering `cost`, spending the specialised resources first (card resources, steel, titanium),
 * then M€, then heat. Returns undefined when the player can't cover it.
 *
 * `reserve` is M€ the payment must leave in hand, for a charge that comes after it (the Reds' tax). Heat that pays
 * like M€ may stand in for a reserve M€ can't keep; otherwise a reserve larger than the player's M€ means no payment.
 */
export function buildPayment(cost: number, payWith: PayWith, me: Purse, reserve = 0): Payment | undefined {
  const payment: Payment = {...Payment.EMPTY};
  let covered = 0;
  let megacredits = me.megacredits - reserve;
  let heat = me.heat;
  if (megacredits < 0) {
    if (payWith.heat !== true || heat + megacredits < 0) {
      return undefined;
    }
    heat += megacredits;
    megacredits = 0;
  }

  const special: Array<['microbes' | 'floaters' | 'graphene' | 'kuiperAsteroids' | 'spireScience' | 'steel' | 'titanium', number, number]> = [];
  if (payWith.microbes !== undefined && payWith.microbes > 0) {
    special.push(['microbes', MICROBES_VALUE, payWith.microbes]);
  }
  if (payWith.floaters !== undefined && payWith.floaters > 0) {
    special.push(['floaters', FLOATERS_VALUE, payWith.floaters]);
  }
  if (payWith.graphene !== undefined && payWith.graphene > 0) {
    special.push(['graphene', GRAPHENE_VALUE, payWith.graphene]);
  }
  if (payWith.kuiperAsteroids !== undefined && payWith.kuiperAsteroids > 0) {
    special.push(['kuiperAsteroids', DEFAULT_PAYMENT_VALUES.kuiperAsteroids, payWith.kuiperAsteroids]);
  }
  if (payWith.spireScience !== undefined && payWith.spireScience > 0) {
    special.push(['spireScience', DEFAULT_PAYMENT_VALUES.spireScience, payWith.spireScience]);
  }
  if (payWith.titanium) {
    special.push(['titanium', me.titaniumValue, me.titanium]);
  }
  if (payWith.steel) {
    special.push(['steel', me.steelValue, me.steel]);
  }
  // Use whole units without overpaying.
  for (const [res, rate, have] of special) {
    const use = Math.min(have, Math.floor((cost - covered) / rate));
    payment[res] = use;
    covered += use * rate;
  }
  // If M€ can't cover the gap, overpay with one more unit.
  for (const [res, rate, have] of special) {
    if (cost - covered > megacredits && payment[res] < have) {
      payment[res]++;
      covered += rate;
    }
  }
  const mc = Math.min(megacredits, Math.max(0, cost - covered));
  payment.megacredits = mc;
  covered += mc;
  if (covered < cost && payWith.heat) {
    const fromHeat = Math.min(heat, cost - covered);
    payment.heat = fromHeat;
    covered += fromHeat;
  }
  return covered >= cost ? payment : undefined;
}
