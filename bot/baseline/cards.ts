import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Tag} from '@/common/cards/Tag';
import {newCard} from '@/server/createCard';
import {ICard} from '@/server/cards/ICard';
import {Behavior} from '@/server/behavior/Behavior';

/* Static, public facts about a card: what's printed on it. Never game state. */
export type CardInfo = {
  name: CardName;
  card: ICard;
  cost: number;
  tags: ReadonlyArray<Tag>;
  type: CardType;
  behavior: Behavior | undefined;
  /* The repeatable blue-card action, when the card declares it as data. */
  actionBehavior: Behavior | undefined;
  /* True when the card has an action whose effect is only in code. */
  hasCodedAction: boolean;
  /* True when the card does something on play that isn't captured by `behavior`. */
  hasCodedPlay: boolean;
  /* True when the card has ongoing effects (triggers, discounts, requirement bonuses) written in code. */
  hasCodedEffect: boolean;
};

const EFFECT_METHOD = /^(on[A-Z]|getCardDiscount|getRequirementBonus|getGlobalParameterRequirementBonus)/;

/* True when the card's own class (not the shared base classes) defines an effect hook. */
function definesEffect(proto: object): boolean {
  return Object.getOwnPropertyNames(proto).some((m) => EFFECT_METHOD.test(m));
}

const cache = new Map<string, CardInfo | undefined>();

/* Returns what's printed on the card, or undefined for things that aren't cards (e.g. standard projects). */
export function cardInfo(name: CardName | string): CardInfo | undefined {
  if (cache.has(name)) {
    return cache.get(name);
  }
  let info: CardInfo | undefined;
  try {
    const card = newCard(name as CardName);
    const proto = Object.getPrototypeOf(card);
    const actionBehavior = (card as unknown as {properties?: {action?: Behavior}}).properties?.action;
    info = {
      name: card.name,
      card,
      cost: card.cost ?? 0,
      tags: card.tags,
      type: card.type,
      behavior: card.behavior,
      actionBehavior,
      hasCodedAction: actionBehavior === undefined && typeof (card as unknown as {action?: unknown}).action === 'function',
      hasCodedPlay: Object.prototype.hasOwnProperty.call(proto, 'bespokePlay'),
      hasCodedEffect: definesEffect(proto),
    };
  } catch {
    info = undefined;
  }
  cache.set(name, info);
  return info;
}
