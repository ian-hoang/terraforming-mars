/*
 * Writes what is printed on every card as numbers, for bot/train.py.
 *
 * The position judge has to learn what hundreds of cards mean. Knowing what they have in common, it learns about all
 * plant cards from each of them.
 *
 *   npx tsx bot/attributes.ts --out local/cards.json
 */
import * as fs from 'fs';
import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Tag} from '@/common/cards/Tag';
import {Units} from '@/common/Units';
import {CardRequirementDescriptor} from '@/common/cards/CardRequirementDescriptor';
import {Behavior} from '@/server/behavior/Behavior';
import {Countable} from '@/server/behavior/Countable';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {CardInfo, cardInfo} from '@/server/bot/cards';
import {asArray} from '@/common/utils/utils';
import {Flags} from './arena';
import {isScript} from './params';

const TAGS: ReadonlyArray<Tag> = [
  Tag.BUILDING, Tag.SPACE, Tag.SCIENCE, Tag.POWER, Tag.EARTH, Tag.JOVIAN, Tag.VENUS,
  Tag.PLANT, Tag.MICROBE, Tag.ANIMAL, Tag.CITY, Tag.WILD,
];
const UNITS: ReadonlyArray<keyof Units> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];
const TYPES: ReadonlyArray<CardType> = [CardType.EVENT, CardType.ACTIVE, CardType.AUTOMATED, CardType.PRELUDE, CardType.CORPORATION];

/* A typical value for an amount that depends on the game, like 1 per plant tag. */
const TYPICAL_COUNT = 2.5;

function amount(c: Countable | undefined): number {
  if (c === undefined) {
    return 0;
  }
  return typeof c === 'number' ? c : TYPICAL_COUNT * (c.each ?? 1) / (c.per ?? 1);
}

/* What a behavior does once, each entry named. */
function effects(b: Behavior | undefined): Record<string, number> {
  const e: Record<string, number> = {};
  for (const unit of UNITS) {
    const spend = (b?.spend as Partial<Units> | undefined)?.[unit];
    e[`${unit} production`] = amount(b?.production?.[unit]);
    e[unit] = amount(b?.stock?.[unit]) - (typeof spend === 'number' ? spend : 0);
  }
  e.tr = amount(b?.tr);
  e.temperature = b?.global?.temperature ?? 0;
  e.oxygen = b?.global?.oxygen ?? 0;
  e.venus = b?.global?.venus ?? 0;
  e.oceans = b?.ocean === undefined ? 0 : b.ocean.count ?? 1;
  e.city = b?.city === undefined ? 0 : 1;
  e.greenery = b?.greenery === undefined ? 0 : 1;
  e.tile = b?.tile === undefined ? 0 : 1;
  const draw = b?.drawCard;
  e.cards = draw === undefined ? 0 : typeof draw === 'number' ? draw : draw.keep ?? amount(draw.count);
  e.resources = amount(b?.addResources) + asArray(b?.addResourcesToAnyCard ?? []).reduce((acc, a) => acc + amount(a.count), 0);
  e.attack = (b?.removeAnyPlants ?? 0) + (b?.decreaseAnyProduction?.count ?? 0) * 3 + (b?.removeResourcesFromAnyCard === undefined ? 0 : 2);
  e.colony = b?.colonies?.buildColony === undefined ? 0 : 1;
  e.fleet = b?.colonies?.addTradeFleet ?? 0;
  e.delegates = b?.turmoil?.sendDelegates === undefined ? 0 : amount(b.turmoil.sendDelegates.count);
  if (b?.or !== undefined && b.or.behaviors.length > 0) {
    // A choice is worth something between its options: count each at its share.
    for (const option of b.or.behaviors) {
      for (const [name, value] of Object.entries(effects(option))) {
        e[name] = (e[name] ?? 0) + value / b.or.behaviors.length;
      }
    }
  }
  return e;
}

/* How far off a requirement is at the start of the game, as a share of its track. Max requirements are kept apart. */
function requirement(requirements: ReadonlyArray<CardRequirementDescriptor>): Record<string, number> {
  const e: Record<string, number> = {
    'needs temperature': 0, 'needs oxygen': 0, 'needs oceans': 0, 'needs venus': 0, 'needs tags': 0, 'needs other': 0,
    'under temperature': 0, 'under oxygen': 0, 'under oceans': 0, 'under venus': 0,
  };
  for (const r of requirements) {
    const kind = r.max === true ? 'under' : 'needs';
    const share = (x: number) => (r.max === true ? 1 - x : x);
    if (r.temperature !== undefined) {
      e[`${kind} temperature`] = share((r.temperature + 30) / 38);
    } else if (r.oxygen !== undefined) {
      e[`${kind} oxygen`] = share(r.oxygen / 14);
    } else if (r.oceans !== undefined) {
      e[`${kind} oceans`] = share(r.oceans / 9);
    } else if (r.venus !== undefined) {
      e[`${kind} venus`] = share(r.venus / 30);
    } else if (r.tag !== undefined) {
      e['needs tags'] += r.count ?? 1;
    } else {
      e['needs other'] += 1;
    }
  }
  return e;
}

/* Everything printed on a card, each entry named. Every card has the same entries in the same order. */
function attributes(info: CardInfo): Record<string, number> {
  const vp = info.card.victoryPoints;
  const discounts = asArray(info.card.cardDiscount ?? []);
  const e: Record<string, number> = {cost: info.cost};
  TYPES.forEach((type) => {
    e[type] = info.type === type ? 1 : 0;
  });
  TAGS.forEach((tag) => {
    e[`${tag} tags`] = info.tags.filter((t) => t === tag).length;
  });
  e['no tags'] = info.tags.length === 0 ? 1 : 0;
  e.points = typeof vp === 'number' ? vp : 0;
  e['points per resource'] = typeof vp === 'object' && vp.resourcesHere !== undefined ? (vp.each ?? 1) / (vp.per ?? 1) : 0;
  e['points per tag'] = typeof vp === 'object' && vp.tag !== undefined ? (vp.each ?? 1) / (vp.per ?? 1) : 0;
  e['points otherwise'] = vp !== undefined && typeof vp !== 'number' && e['points per resource'] + e['points per tag'] === 0 ? 1 : 0;
  Object.assign(e, effects(info.behavior));
  const action = effects(info.actionBehavior);
  for (const [name, value] of Object.entries(action)) {
    e[`action ${name}`] = value;
  }
  e.action = info.actionBehavior !== undefined || info.hasCodedAction ? 1 : 0;
  Object.assign(e, requirement(info.card.requirements as ReadonlyArray<CardRequirementDescriptor>));
  e.discount = discounts.reduce((acc, d) => acc + (d.tag === undefined ? d.amount : 0), 0);
  e['tag discount'] = discounts.reduce((acc, d) => acc + (d.tag === undefined ? 0 : d.amount), 0);
  e['starting megacredits'] = info.type === CardType.CORPORATION ? (info.card as ICorporationCard).startingMegaCredits : 0;
  e['own effect'] = info.hasCodedEffect ? 1 : 0;
  e['own play'] = info.hasCodedPlay ? 1 : 0;
  return e;
}

function main(): void {
  const flags = new Flags(process.argv.slice(2), ['out']);
  const cards: Record<string, ReadonlyArray<number>> = {};
  let names: ReadonlyArray<string> = [];
  for (const name of Object.values(CardName)) {
    const info = cardInfo(name);
    if (info === undefined) {
      continue;
    }
    const e = attributes(info);
    names = Object.keys(e);
    cards[name] = Object.values(e);
  }
  const out = flags.string('out', 'local/cards.json');
  fs.writeFileSync(out, JSON.stringify({names, cards}));
  console.log(`${Object.keys(cards).length} cards, ${names.length} attributes, to ${out}`);
}

if (isScript('attributes')) {
  main();
}
