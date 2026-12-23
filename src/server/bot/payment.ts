import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {DEFAULT_PAYMENT_VALUES, Payment} from '@/common/inputs/Payment';
import {CardModel} from '@/common/models/CardModel';
import {SelectProjectCardToPlayModel} from '@/common/models/PlayerInputModel';
import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {FLOATERS_VALUE, GRAPHENE_VALUE, MICROBES_VALUE} from '@/common/constants';
import {cardInfo} from './cards';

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

/* What the game lets a player pay with for `c`, one of the cards or standard projects on offer in `input`. */
export function payWithFor(c: CardModel, input: SelectProjectCardToPlayModel): PayWith {
  const tags = cardInfo(c.name)?.tags ?? [];
  const sp = c.standardProjectCanPayWith;
  return {
    steel: tags.includes(Tag.BUILDING) || sp?.steel === true,
    titanium: tags.includes(Tag.SPACE) || sp?.titanium === true,
    heat: input.paymentOptions.heat === true,
    // The server refuses to spend the last microbe on Soil Enrichment or the last floater on Stratospheric Birds.
    microbes: tags.includes(Tag.PLANT) && c.name !== CardName.SOIL_ENRICHMENT ? input.microbes : 0,
    floaters: tags.includes(Tag.VENUS) && c.name !== CardName.STRATOSPHERIC_BIRDS ? input.floaters : 0,
    graphene: tags.includes(Tag.SPACE) || tags.includes(Tag.CITY) ? input.graphene : 0,
    kuiperAsteroids: sp?.kuiperAsteroids === true ? input.kuiperAsteroids : 0,
    // Only standard projects carry `sp`, and Spire's science pays for any of them.
    spireScience: sp !== undefined ? input.spireScience : 0,
  };
}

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
  // That unit may make others unnecessary. Take those out again: the game's own screen won't let anyone overspend by a
  // whole unit.
  for (const [res, rate] of special) {
    const spare = Math.min(payment[res], Math.max(0, Math.floor((covered - cost) / rate)));
    payment[res] -= spare;
    covered -= spare * rate;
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
