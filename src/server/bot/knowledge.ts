import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Tag} from '@/common/cards/Tag';
import {CardResource} from '@/common/CardResource';
import {SpaceBonus} from '@/common/boards/SpaceBonus';
import {CardModel} from '@/common/models/CardModel';
import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {SpaceModel} from '@/common/models/SpaceModel';
import {CardRequirementDescriptor} from '@/common/cards/CardRequirementDescriptor';
import {CardInfo, cardInfo} from './cards';
import type {Econ} from './econ';

/* A hand-written valuation, in M€. */
export type Known = {
  value: number;
  /*
   * True when `value` covers the whole card except its tags, which `Econ` adds itself. False when it covers only
   * what `Econ` cannot read (code-only play, effects and actions) and is added to what it can.
   */
  whole: boolean;
};

/*
 * How often things happen, per player per generation, measured over 80 games of the bot playing itself (base,
 * Corporate Era and Prelude, 2 players, 12.9 generations a game). Tag rates include the tags on events.
 */
const PER_GEN = {
  city: 0.32,
  greenery: 0.88,
  event: 0.43,
  spaceEvent: 0.27,
  /* Project cards costing 20 M€ or more. */
  bigCard: 0.5,
  /* Greenery and city standard projects, the ones that cost 20 M€ or more. */
  bigProject: 0.25,
  /* Standard projects other than selling patents. */
  standardProject: 0.55,
  /* Cards with positive printed VP, including VP per resource. */
  vpCard: 1.0,
} as const;

/* Tags of each kind a player plays per generation, measured over the bot playing itself. */
export const TAG_RATE: Readonly<Partial<Record<Tag, number>>> = {
  [Tag.SCIENCE]: 0.43,
  [Tag.EARTH]: 0.34,
  [Tag.JOVIAN]: 0.2,
  [Tag.POWER]: 0.27,
  [Tag.BUILDING]: 0.86,
  [Tag.SPACE]: 0.66,
  [Tag.PLANT]: 0.36,
  [Tag.MICROBE]: 0.16,
  [Tag.ANIMAL]: 0.14,
};

/* Pace for tags `TAG_RATE` doesn't list. */
export const OTHER_TAG_RATE = 0.15;

/* Share of the base rates that the cards already in hand stand for, so they aren't counted twice. */
export const HAND_SHARE = 0.15;

/* Share of the project deck with a microbe tag (base, Corporate Era, Prelude: 17 of 215). */
const MICROBE_SHARE = 0.08;

/* Size of one step of each global parameter, in its own units. */
const STEP = {temperature: 2, oxygen: 1, oceans: 1, venus: 2} as const;

/* Expectations about the rest of the game, seen from one player's seat `g` generations from the end. */
class Forecast {
  constructor(public readonly e: Econ, public readonly g: number) {}

  public get me(): PublicPlayerModel {
    return this.e.me;
  }

  public get players(): number {
    return Math.max(1, this.e.view.players.length);
  }

  /*
   * Present value of something that happens `perGen` times a generation until the end, worth `value(left)` when
   * `left` generations remain.
   *
   * Payouts in M€ or other resources are discounted like income. VP is not: `Econ.vp` already prices it.
   */
  public stream(perGen: number, value: (left: number) => number, discounted = true): number {
    const r = this.e.params.discount;
    let v = 0;
    for (let t = 0; t < this.g; t++) {
      const share = Math.min(1, this.g - t);
      v += perGen * share * value(this.g - t) * (discounted ? Math.pow(r, t) : 1);
    }
    return v;
  }

  /*
   * Cards the player is expected to play from hand, each with the chance it gets played.
   *
   * Before the opening purchase the hand is empty, so the dealt cards stand in, at the share the bot usually keeps.
   */
  public hand(exclude?: CardName): Array<{info: CardInfo, card: CardModel, weight: number}> {
    const view = this.e.view;
    const opening = view.cardsInHand.length === 0 && this.me.tableau.length === 0;
    const inHand = opening ? view.dealtProjectCards : view.cardsInHand;
    // Near the end, fewer of the cards in hand get played.
    const weight = opening ? 0.4 : 0.7 * Math.min(1, 0.3 + this.g / 3);
    const result: Array<{info: CardInfo, card: CardModel, weight: number}> = [];
    for (const card of inHand) {
      const info = card.name === exclude ? undefined : cardInfo(card.name);
      if (info !== undefined) {
        result.push({info, card, weight});
      }
    }
    return result;
  }

  /* Tags among `tags` expected from the cards in hand. Event tags count only when `events` is true. */
  public handTags(tags: ReadonlyArray<Tag>, events: boolean, exclude?: CardName): number {
    let n = 0;
    for (const {info, weight} of this.hand(exclude)) {
      if (info.type === CardType.EVENT && !events) {
        continue;
      }
      n += weight * info.tags.filter((t) => tags.includes(t)).length;
    }
    return n;
  }

  /* Rate per generation at which the player plays tags among `tags`, from new cards. */
  public tagRate(tags: ReadonlyArray<Tag>): number {
    return tags.reduce((acc, t) => acc + (TAG_RATE[t] ?? 0), 0) * (1 - HAND_SHARE);
  }

  /*
   * Present value of each tag among `tags` the player will play from now on, worth `value(left)` each: from hand
   * soon, and from new cards at the measured rate.
   */
  public perTag(tags: ReadonlyArray<Tag>, value: (left: number) => number, discounted = true, exclude?: CardName): number {
    const soon = this.handTags(tags, true, exclude) * value(this.g) * (discounted ? 0.9 : 1);
    return soon + this.stream(this.tagRate(tags), value, discounted);
  }

  /* Number of tags among `tags` the player will play from now on. */
  public tagsToCome(tags: ReadonlyArray<Tag>, exclude?: CardName): number {
    return this.handTags(tags, true, exclude) + this.tagRate(tags) * this.g;
  }

  /* Empty land spaces left on Mars. */
  public emptyLand(): Array<SpaceModel> {
    return this.e.view.game.spaces.filter((s) => this.e.board.isEmptyLand(s));
  }

  /* Cities every player together will place from now on, limited by the land left. */
  public citiesPerGen(): number {
    const room = this.emptyLand().length / 3 / Math.max(1, this.g);
    return Math.min(PER_GEN.city * this.players, room);
  }

  /* Greeneries the player will place from now on: from the plants it makes, and from cards and projects. */
  public myGreeneries(): number {
    const fromPlants = (this.me.plants + this.me.plantProduction * this.g) / 8;
    return Math.max(PER_GEN.greenery * 0.6 * this.g, fromPlants + 0.3 * this.g);
  }

  /* Best value of one resource of this type on one of my played cards, or undefined when I have none. */
  public bestTarget(type: CardResource, exclude?: CardName): number | undefined {
    const values = this.e.resourcesOfType(this.me, type)
      .filter((x) => x.info.name !== exclude)
      .map((x) => this.e.resourceOnCard(x.info, this.g));
    return values.length === 0 ? undefined : Math.max(...values);
  }

  /* Value of a production change of a standard resource, with the energy curve `Econ` applies. */
  public production(r: 'megacredits' | 'steel' | 'titanium' | 'plants' | 'energy' | 'heat', amount: number): number {
    return this.e.productionChange(r, amount, this.g);
  }

  /* Value of placing a city on the best of `spaces`, or undefined when there is none. */
  public bestCity(spaces: ReadonlyArray<SpaceModel>): number | undefined {
    const values = spaces.map((s) => this.e.siteValue(s, 'city', this.g));
    return values.length === 0 ? undefined : Math.max(...values);
  }

  /*
   * Steps by which a card's global requirements are still unmet (`short`), and by which its max requirements are
   * already exceeded (`missed`). Both are 0 when the card is playable as far as global parameters go.
   */
  public globalShortfall(info: CardInfo): {short: number, missed: number} {
    const game = this.e.view.game;
    let short = 0;
    let missed = 0;
    const check = (need: number | undefined, have: number, max: boolean | undefined, step: number) => {
      if (need === undefined) {
        return;
      }
      if (max === true) {
        missed = Math.max(missed, (have - need) / step);
      } else {
        short = Math.max(short, (need - have) / step);
      }
    };
    for (const r of info.card.requirements as ReadonlyArray<CardRequirementDescriptor>) {
      check(r.temperature, game.temperature, r.max, STEP.temperature);
      check(r.oxygen, game.oxygenLevel, r.max, STEP.oxygen);
      check(r.oceans, game.oceans, r.max, STEP.oceans);
      check(r.venus, game.venusScaleLevel, r.max, STEP.venus);
    }
    return {short, missed};
  }

  /* Counts the cards in hand that 2 steps of global-requirement leeway would let the player play sooner. */
  public cardsHelpedByLeeway(exclude: CardName): number {
    let n = 0;
    for (const {info, weight} of this.hand(exclude)) {
      const {short, missed} = this.globalShortfall(info);
      if ((short > 0 && short <= 2) || (missed > 0 && missed <= 2)) {
        n += weight;
      }
    }
    return n;
  }

  /* True when the card is in my hand, so the bot is deciding whether to play it rather than whether to keep it. */
  public inHand(name: CardName): boolean {
    return this.e.view.cardsInHand.some((c) => c.name === name);
  }
}

/*
 * What the bot knows about cards whose rules are written in code instead of data.
 *
 * `Econ` reads a card's declared behavior. Triggered effects, custom play logic and custom actions are invisible
 * to it, and it falls back to assuming such a card is fairly priced. An entry here replaces that guess.
 */
export class Knowledge {
  /* Values playing the project card `gensLeft` generations from the end, or undefined when there is no entry. */
  public static card(info: CardInfo, econ: Econ, gensLeft: number): Known | undefined {
    const f = new Forecast(econ, gensLeft);
    const e = econ;
    const g = gensLeft;
    const whole = (value: number): Known => ({value, whole: true});
    const extra = (value: number): Known => ({value, whole: false});
    const declared = () => e.behavior(info.behavior, info, g);
    const printedVp = () => (typeof info.card.victoryPoints === 'number' ? info.card.victoryPoints * e.vp(g) : 0);
    const plant = (left: number) => e.unit('plants', left);

    switch (info.name) {
    // ---------- Triggered effects ----------
    case CardName.ARCTIC_ALGAE: {
      // 2 plants for every ocean still to come, whoever places it.
      const oceans = e.oceanSteps * Math.min(1, g / Math.max(0.5, e.gensLeft));
      return whole(declared() + f.stream(oceans / Math.max(1, g), (l) => 2 * plant(l)));
    }
    case CardName.ECOLOGICAL_ZONE: {
      // 1 animal per plant or animal tag I play, including its own two. Predators may eat some.
      const animals = 2 + f.tagsToCome([Tag.PLANT, Tag.ANIMAL], info.name);
      const sites = f.emptyLand().filter((s) => e.board.adjacent(s.id).some((a) => e.board.isGreenery(a)));
      const site = Math.max(0, ...sites.map((s) => e.siteValue(s, 'other', g)));
      return whole(site + 0.9 * animals / 2 * e.vp(g));
    }
    case CardName.HERBIVORES:
      // 1 animal per greenery I place.
      return whole(declared() + f.myGreeneries() / 2 * e.vp(g));
    case CardName.PETS:
      // 1 animal per city anyone places. Pets can't be eaten.
      return whole(declared() + f.citiesPerGen() * g / 2 * e.vp(g));
    case CardName.OLYMPUS_CONFERENCE: {
      // Every second science tag I play, this one first, draws a card.
      return whole(printedVp() + 0.5 * f.perTag([Tag.SCIENCE], (l) => e.cardDraw(l), true, info.name));
    }
    case CardName.MARS_UNIVERSITY:
      // Each science tag I play, this one too, swaps a card in hand for a fresh one: worth about 1 M€.
      return whole(printedVp() + 1 + f.perTag([Tag.SCIENCE], () => 1, true, info.name));
    case CardName.VIRAL_ENHANCERS: {
      // A plant, or a resource on the card played, for each plant, microbe or animal tag I play, its own too.
      const each = (l: number) => Math.max(plant(l), 1.5);
      return whole(each(g) + f.perTag([Tag.PLANT, Tag.MICROBE, Tag.ANIMAL], each, true, info.name));
    }
    case CardName.DECOMPOSERS: {
      // 1 microbe per plant, microbe or animal tag I play, its own too; 3 microbes are 1 VP.
      const microbes = 1 + f.tagsToCome([Tag.PLANT, Tag.MICROBE, Tag.ANIMAL], info.name);
      return whole(microbes / 3 * e.vp(g));
    }
    case CardName.ROVER_CONSTRUCTION:
      return whole(printedVp() + f.stream(f.citiesPerGen(), () => 2));
    case CardName.OPTIMAL_AEROBRAKING: {
      const each = (l: number) => 3 + 3 * e.unit('heat', l);
      const fromHand = f.hand().filter((h) => h.info.type === CardType.EVENT && h.info.tags.includes(Tag.SPACE))
        .reduce((acc, h) => acc + h.weight, 0);
      return whole(fromHand * each(g) * 0.9 + f.stream(PER_GEN.spaceEvent * (1 - HAND_SHARE), each));
    }
    case CardName.MEDIA_GROUP: {
      const fromHand = f.hand(info.name).filter((h) => h.info.type === CardType.EVENT).reduce((acc, h) => acc + h.weight, 0);
      return whole(fromHand * 3 * 0.9 + f.stream(PER_GEN.event * (1 - HAND_SHARE), () => 3));
    }
    case CardName.STANDARD_TECHNOLOGY:
      // Standard projects cluster at the end of the game, where the discount bites hardest.
      return whole(f.stream(PER_GEN.standardProject * 0.8, () => 3));
    case CardName.IMMIGRANT_CITY: {
      // +1 M€ production for every city anyone places, this one first.
      const site = e.city(g);
      const box = f.production('energy', -1) + f.production('megacredits', -2);
      const own = f.production('megacredits', 1);
      return whole(site + box + own + f.stream(f.citiesPerGen(), (l) => e.production('megacredits', l)));
    }
    case CardName.INDENTURED_WORKERS: {
      // The next card this generation costs 8 M€ less. Only worth playing with that card ready.
      const vp = printedVp();
      if (!f.inHand(info.name)) {
        return whole(5 * Math.min(1, g / 2) + vp);
      }
      const me = f.me;
      const ready = f.hand(info.name).filter(({info: other, card}) => {
        const cost = card.calculatedCost ?? other.cost;
        return cost >= 4 && e.requirements(other).delay === 0 && me.megacredits + me.steel * me.steelValue + me.titanium * me.titaniumValue >= cost - 8;
      });
      const saved = Math.max(0, ...ready.map(({info: other, card}) => Math.min(8, card.calculatedCost ?? other.cost)));
      return whole(saved * 0.95 + vp);
    }
    case CardName.PROTECTED_HABITATS: {
      // Saves what opponents' attacks would take: some plants, and animals or microbes worth VP.
      const exposed = f.me.plants * plant(g) * 0.2 +
        e.resourcesOfType(f.me, CardResource.ANIMAL).length * e.vp(g) * 0.4 +
        e.resourcesOfType(f.me, CardResource.MICROBE).length * e.vp(g) * 0.2;
      return whole((1 + exposed) * Math.min(1, g / 4) * e.attack() / 0.8);
    }
    case CardName.ADAPTATION_TECHNOLOGY:
      // Plays cards in hand a little sooner, or before their window closes, and the same for cards to come.
      return whole(printedVp() + 3 * f.cardsHelpedByLeeway(info.name) + 0.3 * g);
    case CardName.SPECIAL_DESIGN: {
      if (!f.inHand(info.name)) {
        return whole(2 * Math.min(1, g / 3));
      }
      return whole(Math.min(6, 4 * f.cardsHelpedByLeeway(info.name)));
    }

    // ---------- Custom play ----------
    case CardName.TERRAFORMING_GANYMEDE: {
      const jovian = 1 + e.tagCount(Tag.JOVIAN) + 0.25 * f.handTags([Tag.JOVIAN], false, info.name);
      return whole(printedVp() + jovian * e.tr(g));
    }
    case CardName.NOCTIS_CITY: {
      const noctis = e.view.game.spaces.filter((s) => s.highlight === 'noctis' && s.tileType === undefined);
      const site = f.bestCity(noctis) ?? e.city(g);
      return whole(f.production('megacredits', 3) + f.production('energy', -1) + site);
    }
    case CardName.LAVA_TUBE_SETTLEMENT: {
      const volcanic = f.emptyLand().filter((s) => s.highlight === 'volcanic');
      const anyVolcanic = e.view.game.spaces.some((s) => s.highlight === 'volcanic');
      const site = anyVolcanic ? f.bestCity(volcanic) : e.city(g);
      return whole(declared() + (site ?? 0));
    }
    case CardName.URBANIZED_AREA: {
      const spots = f.emptyLand().filter((s) => e.board.adjacent(s.id).filter((a) => e.board.isCity(a)).length >= 2);
      // With no spot yet, one usually opens up as cities spread.
      const site = f.bestCity(spots) ?? 0.5 * e.city(g);
      return whole(f.production('megacredits', 2) + f.production('energy', -1) + site);
    }
    case CardName.ASTEROID_MINING_CONSORTIUM:
      return whole(printedVp() + Knowledge.steal(f, 'titanium'));
    case CardName.GREAT_ESCARPMENT_CONSORTIUM:
      return whole(Knowledge.steal(f, 'steel'));
    case CardName.POWER_SUPPLY_CONSORTIUM:
    case CardName.ENERGY_TAPPING:
      return whole(printedVp() + Knowledge.steal(f, 'energy'));
    case CardName.HACKERS: {
      // `Econ` reads the production box; the 2 M€ production taken from an opponent is code.
      const target = e.opponents.some((p) => p.megacreditProduction >= -3 && p.protectedProduction?.megacredits !== 'on');
      return extra(target ? 2 * e.production('megacredits', g) * e.attack() : 0);
    }
    case CardName.ROBOTIC_WORKFORCE: {
      const boxes = f.me.tableau
        .map((c) => cardInfo(c.name))
        .filter((x): x is CardInfo => x !== undefined && x.tags.includes(Tag.BUILDING) && x.behavior?.production !== undefined)
        .map((x) => e.behavior({production: x.behavior?.production}, x, g));
      if (boxes.length > 0) {
        return whole(Math.max(...boxes));
      }
      return whole(f.inHand(info.name) ? 0 : 6 * Math.min(1, g / 4));
    }
    case CardName.MOSS:
      return extra(-plant(g));
    case CardName.NITROPHILIC_MOSS:
      return extra(-2 * plant(g));
    case CardName.INSULATION: {
      const heat = f.inHand(info.name) ? f.me.heatProduction : Math.max(1, f.me.heatProduction);
      return whole(heat * Math.max(0, e.production('megacredits', g) - e.production('heat', g)));
    }
    case CardName.INDUSTRIAL_CENTER:
      // The tile next to a city, plus the declared action at `Econ`'s usual pace.
      return whole(2 + e.actionPerUse(info, g) * (1 + e.annuity(g)) * 0.85);
    case CardName.LARGE_CONVOY: {
      const animals = f.bestTarget(CardResource.ANIMAL);
      return extra(Math.max(5 * plant(g), animals === undefined ? 0 : 4 * animals));
    }
    case CardName.NITROGEN_RICH_ASTEROID:
      return extra(f.production('plants', e.tagCount(Tag.PLANT) >= 3 ? 4 : 1));
    case CardName.IMPORTED_HYDROGEN: {
      const microbes = f.bestTarget(CardResource.MICROBE) ?? 0;
      const animals = f.bestTarget(CardResource.ANIMAL) ?? 0;
      return extra(Math.max(3 * plant(g), 3 * microbes, 2 * animals));
    }
    case CardName.FLOODING: {
      // The ocean, and 4 M€ from an opponent with a tile next to a free ocean space.
      const oceans = e.legalSites('ocean');
      const victims = e.opponents.filter((p) => oceans.some((s) => e.board.adjacent(s.id).some((a) => a.color === p.color && a.tileType !== undefined)));
      const take = Math.max(0, ...victims.map((p) => Math.min(4, p.megacredits)));
      return whole(e.ocean(g) + printedVp() + take * e.attack());
    }
    case CardName.HIRED_RAIDERS: {
      const best = Math.max(0, ...e.opponents.map((p) => Math.max(
        Math.min(2, p.steel) * e.unit('steel', g),
        Math.min(3, p.megacredits))));
      return whole(best * (1 + e.attack()));
    }
    case CardName.SABOTAGE: {
      const best = Math.max(0, ...e.opponents.map((p) => Math.max(
        Math.min(3, p.titanium) * p.titaniumValue,
        Math.min(4, p.steel) * p.steelValue,
        Math.min(7, p.megacredits))));
      return whole(best * e.attack());
    }
    case CardName.VIRUS: {
      // Protected Habitats guards plants and animals alike; its holder shows plants as protected.
      const open = e.opponents.filter((p) => p.protectedResources?.plants !== 'on');
      const plants = Math.max(0, ...open.map((p) => Math.min(5, p.plants)));
      const animals = open
        .flatMap((p) => e.resourcesOfType(p, CardResource.ANIMAL))
        .map((x) => e.removalValue(x.card, 2, g));
      return whole(Math.max(plants * plant(g) * e.attack(), ...animals, 0));
    }
    case CardName.LAND_CLAIM:
      return whole(1.5 * Math.min(1, g / 3));
    case CardName.MINING_AREA:
    case CardName.MINING_RIGHTS: {
      const mine = (s: SpaceModel) => e.board.adjacent(s.id).some((a) => a.color === f.me.color && a.tileType !== undefined && !e.board.isOcean(a));
      const spots = f.emptyLand().filter((s) => (s.bonus.includes(SpaceBonus.STEEL) || s.bonus.includes(SpaceBonus.TITANIUM)) &&
        (info.name === CardName.MINING_RIGHTS || mine(s)));
      const values = spots.map((s) => e.siteValue(s, 'other', g) +
        (s.bonus.includes(SpaceBonus.TITANIUM) ? e.production('titanium', g) : e.production('steel', g)));
      return whole(values.length > 0 ? Math.max(...values) : 0);
    }
    case CardName.LOCAL_HEAT_TRAPPING: {
      const animals = f.bestTarget(CardResource.ANIMAL);
      const gain = Math.max(4 * plant(g), animals === undefined ? 0 : 2 * animals);
      return whole(gain - 5 * e.unit('heat', g));
    }

    // ---------- Custom actions ----------
    case CardName.SEARCH_FOR_LIFE: {
      // 1 M€ a generation to reveal a card; any microbe found makes it 3 VP.
      const found = 1 - Math.pow(1 - MICROBE_SHARE, Math.max(0, g));
      return whole(3 * found * e.vp(g) - f.stream(1, () => 1));
    }
    case CardName.EXTREME_COLD_FUNGUS: {
      const microbes = f.bestTarget(CardResource.MICROBE);
      const perUse = Math.max(plant(g), microbes === undefined ? 0 : 2 * microbes);
      return whole(perUse * (1 + e.annuity(g)) * 0.85);
    }
    case CardName.POWER_INFRASTRUCTURE: {
      // Turns energy that would become heat into M€.
      const energy = Math.max(1, f.me.energyProduction) * 0.7;
      return whole(f.stream(energy, (l) => Math.max(0, 1 - e.unit('heat', l))));
    }
    }
    return undefined;
  }

  /* Values "decrease any production 1 step and increase yours 1 step" for one resource. */
  private static steal(f: Forecast, r: 'titanium' | 'steel' | 'energy'): number {
    const e = f.e;
    const field = r === 'titanium' ? 'titaniumProduction' : r === 'steel' ? 'steelProduction' : 'energyProduction';
    const gain = f.production(r, 1);
    const target = e.opponents.some((p) => p[field] > 0 && p.protectedProduction?.[r] !== 'on');
    // With no opponent to take from, the player takes from itself and gains nothing.
    return target ? gain + e.production(r, f.g) * e.attack() : 0;
  }

  /*
   * Values a corporation's code-only abilities over a whole game, or undefined when there is no entry.
   *
   * Added to what `Econ` reads off the card: starting M€, declared behavior and first action, discounts, tags.
   */
  public static corporation(name: CardName, econ: Econ): number | undefined {
    const g = Math.max(econ.gensLeft, 9);
    const f = new Forecast(econ, g);
    const e = econ;
    switch (name) {
    case CardName.CREDICOR: {
      // 4 M€ back on every card or standard project costing 20 M€ or more.
      const soon = f.hand().filter((h) => h.info.cost >= 20).reduce((acc, h) => acc + h.weight, 0);
      return 4 * (soon * 0.85 + f.stream(PER_GEN.bigCard * (1 - HAND_SHARE) + PER_GEN.bigProject, () => 1));
    }
    case CardName.ECOLINE: {
      // Greeneries for 7 plants instead of 8, on the plants it makes. `Econ` reads the discount as a flat 3 M€.
      const plants = (left: number) => 2 + 0.25 * (g - left);
      return f.stream(1, (l) => plants(l) * (1 / 7 - 1 / 8) * e.greenery(l)) - 3;
    }
    case CardName.HELION: {
      // Heat spends as M€, so heat is worth at least 1 M€, most of all once the temperature is maxed.
      const heat = (left: number) => 3 + 0.2 * (g - left);
      const heatUnit = (left: number) => (left > 1.5 ? e.unit('heat', left) : 0.3);
      return f.stream(1, (l) => heat(l) * Math.max(0, 1 - heatUnit(l)));
    }
    case CardName.INTERPLANETARY_CINEMATICS: {
      // 2 M€ per event. The 20 starting steel take about 3 generations of building cards to spend, so they are
      // worth about 0.78 of what `Econ` reads for them.
      const soon = f.hand().filter((h) => h.info.type === CardType.EVENT).reduce((acc, h) => acc + h.weight, 0);
      const steel = -20 * e.unit('steel', g) * (1 - Math.pow(e.params.discount, 1.5));
      return 2 * (soon * 0.9 + f.stream(PER_GEN.event * (1 - HAND_SHARE), () => 1)) + steel;
    }
    case CardName.INVENTRIX: {
      // Global requirements +-2 for the whole game: some cards in hand and to come get played a generation or
      // so sooner, or before their window closes.
      let helped = 0;
      for (const {info, weight} of f.hand()) {
        const {short, missed} = f.globalShortfall(info);
        if (short > 0 || missed > 0) {
          helped += weight;
        }
      }
      return 1.5 * helped + f.stream(0.1, () => 1.5);
    }
    case CardName.MINING_GUILD: {
      // +1 steel production for each tile I place on a steel or titanium bonus.
      const land = f.emptyLand();
      const metal = land.filter((s) => s.bonus.includes(SpaceBonus.STEEL) || s.bonus.includes(SpaceBonus.TITANIUM)).length;
      // Tiles go to bonus spaces somewhat more often than chance would say.
      const share = 1.3 * metal / Math.max(1, land.length);
      return f.stream((PER_GEN.city + PER_GEN.greenery) * share, (l) => e.production('steel', l));
    }
    case CardName.PHOBOLOG: {
      // `Econ` reads the card before it is played: the 10 starting titanium at the old value of 3, and the +1 on
      // titanium against a trickle. Owners keep spending titanium all game.
      const read = 1 * (e.me.titanium + (e.me.titaniumProduction + 0.5) * e.annuity(g)) * 0.8;
      const stock = 10 * 0.75;
      const later = f.stream(1.2, () => 0.8);
      return stock + later - read;
    }
    case CardName.SATURN_SYSTEMS: {
      // +1 M€ production for every Jovian tag anyone plays.
      const mine = f.handTags([Tag.JOVIAN], true) * e.production('megacredits', g) * 0.9;
      return mine + f.stream((TAG_RATE[Tag.JOVIAN] ?? 0) * f.players, (l) => e.production('megacredits', l));
    }
    case CardName.TERACTOR:
      return Knowledge.discountCorrection(f, Tag.EARTH, 3);
    case CardName.THORGATE:
      // The Power Plant standard project is 3 M€ cheaper too.
      return Knowledge.discountCorrection(f, Tag.POWER, 3) + 3 * f.stream(0.1, () => 1);
    case CardName.CHEUNG_SHING_MARS:
      return Knowledge.discountCorrection(f, Tag.BUILDING, 2);
    case CardName.THARSIS_REPUBLIC: {
      // The first city earns +1 M€ production and 3 M€; then every city: +1 M€ production, and 3 M€ for mine.
      const first = e.production('megacredits', g) + 3;
      const anyCity = f.stream(f.citiesPerGen(), (l) => e.production('megacredits', l));
      const myCity = f.stream(PER_GEN.city, () => 3);
      return first + anyCity + myCity;
    }
    case CardName.ROBINSON_INDUSTRIES:
      // 4 M€ for +1 of my lowest production, often a metal or plants early. The bot uses it in 0.6 of its
      // generations (measured), late ones included, where it loses money.
      return f.stream(0.6, (l) => 1.5 * e.annuity(l) - 4) - Knowledge.codedActionRead(e, g);
    case CardName.POINT_LUNA: {
      // A card for every Earth tag I play.
      return f.perTag([Tag.EARTH], (l) => e.cardDraw(l));
    }
    case CardName.VALLEY_TRUST:
      // As first action, the best of 3 preludes; a typical pick is worth 24 M€ to the bot. (A guess from the
      // bot's own prelude values, not measured per game.)
      return 24 + Knowledge.discountCorrection(f, Tag.SCIENCE, 2);
    }
    return undefined;
  }

  /*
   * Difference between what a tag discount is worth over the game and what `Econ` reads for it.
   *
   * `Econ` reads `amount` x annuity x 0.7, the same for every tag. The real value follows how often the tag comes.
   */
  private static discountCorrection(f: Forecast, tag: Tag, amount: number): number {
    const real = amount * f.perTag([tag], () => 1);
    const read = amount * f.e.annuity(f.g) * 0.7;
    return real - read;
  }

  /* What `Econ` reads for a code-only action on a corporation: 1.5 M€ a use. */
  private static codedActionRead(e: Econ, g: number): number {
    return 1.5 * (1 + e.annuity(g)) * 0.85;
  }

  /* Values a prelude played at the start of the game, or undefined when there is no entry. */
  public static prelude(info: CardInfo, econ: Econ): Known | undefined {
    const g = Math.max(econ.gensLeft, 9);
    const f = new Forecast(econ, g);
    const e = econ;
    switch (info.name) {
    case CardName.AQUIFER_TURBINES:
      return {value: e.behavior(info.behavior, info, g) + e.ocean(g) - 3, whole: true};
    case CardName.ECCENTRIC_SPONSOR: {
      // Plays a card from hand for 25 M€ less. Global requirements still apply, at their opening values.
      const ready = f.hand().filter((h) => e.requirements(h.info).delay === 0 && h.info.type !== CardType.EVENT);
      const best = Math.max(0, ...ready.map((h) => Math.min(25, h.info.cost) * Math.min(1, 2 * h.weight)));
      return {value: Math.max(5, best * 0.85), whole: true};
    }
    case CardName.ECOLOGY_EXPERTS: {
      // Plays a card from hand ignoring global requirements: worth the generations it would have waited.
      let best = 0;
      for (const h of f.hand()) {
        const delay = e.requirements(h.info).delay;
        if (delay > 0 && f.globalShortfall(h.info).short > 0) {
          const now = e.cardValue(h.info, g);
          const later = e.cardValue(h.info, Math.max(0, g - delay)) * 0.9;
          best = Math.max(best, (now - later) * Math.min(1, 2 * h.weight));
        }
      }
      return {value: e.behavior(info.behavior, info, g) + Math.max(3, best), whole: true};
    }
    }
    return undefined;
  }
}
