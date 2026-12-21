import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {Units} from '@/common/Units';
import {Tag} from '@/common/cards/Tag';
import {CardType} from '@/common/cards/CardType';
import {CardName} from '@/common/cards/CardName';
import {Behavior} from '@/server/behavior/Behavior';
import {Countable, CountableUnits} from '@/server/behavior/Countable';
import {CardRequirementDescriptor} from '@/common/cards/CardRequirementDescriptor';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {CardInfo, cardInfo} from './cards';

/*
 * Every knob the bot's judgement depends on. The arena tunes these by playing bots against each other.
 *
 * All values are in M€-equivalents.
 */
export type Params = {
  /* What 1 VP is worth with lots of game left, and in the final generation. */
  vpEarly: number;
  vpLate: number;
  /* How fast VP value moves from early to late, in generations. */
  vpDecay: number;
  /* What an unknown card in hand is worth when there's plenty of game left. */
  cardDraw: number;
  /* Assumed value-for-money of a card whose effect the bot can't read, as a multiple of its cost. */
  fairPrice: number;
  /* Minimum net value (value minus cost) to bother buying a card. */
  buyThreshold: number;
  /* Minimum net value of a move to take it instead of passing. */
  playThreshold: number;
  /* Global-parameter steps the whole table makes per generation, per player, before acceleration. */
  stepsPerPlayer: number;
  /* Multiplier on everything that hurts an opponent (2-player is zero-sum, so this matters). */
  attackFactor: number;
  /* Scales how much the bot cares about tags (for future synergies, milestones, awards). */
  tagWeight: number;
  /*
   * How much 1 M€ next generation is worth compared to 1 M€ now. Money now snowballs into more engine, so
   * future income is worth less. 0.85 makes +1 M€ production in generation 1 worth about 5 M€, which matches
   * how the game prices production on cards.
   */
  discount: number;
  /* Discount on heat, since the temperature track often closes early. */
  heatDiscount: number;
  /* Generations-left threshold under which the bot starts funding awards. */
  awardHorizon: number;
  /*
   * What 1 M€ kept in the bank is worth compared to spending it now. Below 1 because idle money earns nothing:
   * a card that's merely fair is still better than sitting on the cash.
   */
  holdValue: number;
};

export const DEFAULT_PARAMS: Params = {
  vpEarly: 4.5,
  vpLate: 11,
  vpDecay: 3,
  cardDraw: 3.5,
  fairPrice: 1.1,
  buyThreshold: 0,
  playThreshold: 0,
  stepsPerPlayer: 1.6,
  attackFactor: 0.8,
  tagWeight: 1,
  discount: 0.85,
  heatDiscount: 0.7,
  awardHorizon: 3,
  holdValue: 0.85,
};

type UnitName = keyof Units;
const UNIT_NAMES: ReadonlyArray<UnitName> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];

const TAG_VALUES: Partial<Record<Tag, number>> = {
  [Tag.SCIENCE]: 2,
  [Tag.JOVIAN]: 1.5,
  [Tag.WILD]: 1.5,
  [Tag.EARTH]: 1,
  [Tag.PLANT]: 0.8,
  [Tag.SPACE]: 0.6,
  [Tag.BUILDING]: 0.6,
  [Tag.POWER]: 0.6,
  [Tag.MICROBE]: 0.5,
  [Tag.ANIMAL]: 0.5,
  [Tag.CITY]: 0.5,
  [Tag.VENUS]: 0.5,
};

/*
 * Rough community consensus on how strong the base-game corporations are, beyond what the bot can read off
 * the card. Bonus in M€. Tune with the arena.
 */
const CORP_BONUS: Partial<Record<CardName, number>> = {
  [CardName.THARSIS_REPUBLIC]: 8,
  [CardName.POINT_LUNA]: 6,
  [CardName.TERACTOR]: 5,
  [CardName.ECOLINE]: 4,
  [CardName.SATURN_SYSTEMS]: 4,
  [CardName.CREDICOR]: 3,
  [CardName.INTERPLANETARY_CINEMATICS]: 3,
  [CardName.HELION]: 2,
  [CardName.MINING_GUILD]: 1,
  [CardName.INVENTRIX]: -1,
};

export type RequirementStatus = {
  impossible: boolean;
  /* Estimated generations until the requirement is met. 0 means playable now. */
  delay: number;
};

/* The bot's sense of how much things are worth right now, built only from what the player can see. */
export class Econ {
  public readonly me: PublicPlayerModel;
  public readonly opponents: ReadonlyArray<PublicPlayerModel>;
  public readonly tempSteps: number;
  public readonly oxygenSteps: number;
  public readonly oceanSteps: number;
  public readonly venusSteps: number;
  public readonly stepsLeft: number;
  /* Steps the table makes per generation, estimated. */
  public readonly rate: number;
  /* Production phases still to come. 0 means this is (probably) the last generation. */
  public readonly gensLeft: number;

  constructor(public readonly view: PlayerViewModel, public readonly params: Params) {
    const game = view.game;
    this.me = view.thisPlayer;
    this.opponents = view.players.filter((p) => p.color !== view.thisPlayer.color);
    this.tempSteps = Math.max(0, (8 - game.temperature) / 2);
    this.oxygenSteps = Math.max(0, 14 - game.oxygenLevel);
    this.oceanSteps = Math.max(0, 9 - game.oceans);
    this.venusSteps = game.gameOptions.expansions.venus ? Math.max(0, (30 - game.venusScaleLevel) / 2) : 0;
    const venusCounts = game.gameOptions.requiresVenusTrackCompletion ? this.venusSteps : 0;
    this.stepsLeft = this.tempSteps + this.oxygenSteps + this.oceanSteps + venusCounts;

    const players = view.players.length;
    const totalSteps = 19 + 14 + 9 + (game.gameOptions.requiresVenusTrackCompletion ? 15 : 0);
    const elapsed = Math.max(1, game.generation - 1);
    const observed = (totalSteps - this.stepsLeft) / elapsed;
    this.rate = Math.max(params.stepsPerPlayer * Math.max(players, 2), observed * 1.15);

    if (players === 1) {
      this.gensLeft = Math.max(0, game.lastSoloGeneration - game.generation);
    } else {
      this.gensLeft = Math.max(0, this.stepsLeft / this.rate - 0.6);
    }
  }

  // ---------- Basic exchange rates ----------

  /* Present value of receiving 1 M€ at each of the next `n` production phases. */
  public annuity(n = this.gensLeft): number {
    const r = this.params.discount;
    return r * (1 - Math.pow(r, n)) / (1 - r);
  }

  /*
   * What keeping 1 M€ is worth compared to spending it. Money is worth nothing once the game ends, so in the
   * final generation the bot should turn every M€ it can into points.
   */
  public moneyWeight(): number {
    return Math.min(this.params.holdValue, Math.max(0, this.gensLeft * 0.8));
  }

  /* What 1 VP is worth, given how much game is left. */
  public vp(gensLeft = this.gensLeft): number {
    const p = this.params;
    return p.vpLate + (p.vpEarly - p.vpLate) * (1 - Math.exp(-gensLeft / p.vpDecay));
  }

  /* 1 TR is a VP plus 1 M€ of income every remaining generation. */
  public tr(gensLeft = this.gensLeft): number {
    return this.vp(gensLeft) + this.annuity(gensLeft);
  }

  public cardDraw(gensLeft = this.gensLeft): number {
    return 0.5 + (this.params.cardDraw - 0.5) * Math.min(1, gensLeft / 3);
  }

  public greenery(gensLeft = this.gensLeft): number {
    return (this.oxygenSteps > 0 ? this.tr(gensLeft) : 0) + this.vp(gensLeft) + 0.5;
  }

  public city(gensLeft = this.gensLeft): number {
    return this.vp(gensLeft) * (0.8 + Math.min(2, gensLeft * 0.25)) + 1;
  }

  public ocean(gensLeft = this.gensLeft): number {
    return this.oceanSteps > 0 ? this.tr(gensLeft) + 3 : 0;
  }

  public tempStep(gensLeft = this.gensLeft): number {
    return this.tempSteps > 0 ? this.tr(gensLeft) : 0;
  }

  public oxygenStep(gensLeft = this.gensLeft): number {
    return this.oxygenSteps > 0 ? this.tr(gensLeft) : 0;
  }

  public venusStep(gensLeft = this.gensLeft): number {
    return this.venusSteps > 0 ? this.tr(gensLeft) : 0;
  }

  /* What one unit of a resource in stock is worth. */
  public unit(r: UnitName, gensLeft = this.gensLeft): number {
    switch (r) {
    case 'megacredits': return 1;
    case 'steel': return this.me.steelValue * 0.8;
    case 'titanium': return this.me.titaniumValue * 0.8;
    case 'plants': return this.greenery(gensLeft) / 8 * 0.8;
    case 'heat': return this.heatUnit(gensLeft);
    case 'energy': return Math.max(this.heatUnit(gensLeft), 1) + 0.2;
    }
  }

  private heatUnit(gensLeft: number): number {
    if (this.tempSteps <= 0) {
      return 0.05;
    }
    const raw = this.tr(gensLeft) / 8 * this.params.heatDiscount;
    // Heat beyond what the temperature track can absorb is wasted.
    const futureHeat = this.me.heat + (this.me.heatProduction + this.me.energyProduction) * gensLeft;
    const capacity = this.tempSteps * 8;
    return raw * Math.min(1, capacity / Math.max(8, futureHeat));
  }

  /* What +1 production of a resource is worth over the rest of the game. */
  public production(r: UnitName, gensLeft = this.gensLeft): number {
    const perGen = r === 'energy' ? this.unit('energy', gensLeft) + 0.3 : this.unit(r, gensLeft);
    return perGen * this.annuity(gensLeft);
  }

  /* 2 players is zero-sum; with more players, hurting one opponent helps less. */
  public attack(): number {
    const opponents = this.opponents.length;
    if (opponents === 0) {
      return 0;
    }
    return opponents === 1 ? this.params.attackFactor : this.params.attackFactor * 0.4;
  }

  // ---------- Cards ----------

  /* My tag count, optionally including the tags of a card about to be played. */
  public tagCount(tag: Tag, self?: CardInfo): number {
    let n = this.me.tags[tag] ?? 0;
    if (tag !== Tag.WILD) {
      n += this.me.tags[Tag.WILD] ?? 0;
    }
    if (self !== undefined && self.type !== CardType.EVENT) {
      n += self.tags.filter((t) => t === tag).length;
    }
    return n;
  }

  /* Best guess at what a Countable will evaluate to when the card is played. */
  public count(c: Countable | undefined, self?: CardInfo): number {
    if (c === undefined) {
      return 0;
    }
    if (typeof c === 'number') {
      return c;
    }
    let n = 0;
    if (c.tag !== undefined) {
      const tags = Array.isArray(c.tag) ? c.tag : [c.tag];
      for (const t of tags) {
        n += this.tagCount(t, self);
        if (c.all === true || c.others === true) {
          n += this.opponents.reduce((acc, p) => acc + (p.tags[t] ?? 0), 0);
        }
      }
    } else if (c.cities !== undefined) {
      n = c.all ? this.view.players.reduce((acc, p) => acc + p.citiesCount, 0) : this.me.citiesCount;
    } else if (c.oceans !== undefined) {
      n = this.view.game.oceans;
    } else if (c.greeneries !== undefined) {
      n = this.view.game.spaces.filter((s) => s.tileType === 0 && (c.all || s.color === this.me.color)).length;
    } else if (c.colonies !== undefined) {
      n = this.me.coloniesCount;
    }
    n *= c.each ?? 1;
    if (c.per !== undefined) {
      n = Math.floor(n / c.per);
    }
    return n;
  }

  private unitsValue(units: Partial<CountableUnits> | undefined, self: CardInfo | undefined, each: (r: UnitName) => number): number {
    if (units === undefined) {
      return 0;
    }
    let v = 0;
    for (const r of UNIT_NAMES) {
      const amount = this.count(units[r], self);
      if (amount !== 0) {
        v += amount * each(r);
      }
    }
    return v;
  }

  /* What a resource (animal, microbe, floater...) placed on this card is worth. */
  public resourceOnCard(self: CardInfo | undefined): number {
    if (self === undefined) {
      return 1;
    }
    const vp = self.card.victoryPoints;
    if (typeof vp === 'object' && vp.resourcesHere !== undefined) {
      const each = (vp as {each?: number}).each ?? 1;
      const per = (vp as {per?: number}).per ?? 1;
      return this.vp() * each / per;
    }
    return 1;
  }

  /* Value of executing a behavior once, right now. */
  public behavior(b: Behavior | undefined, self?: CardInfo, gensLeft = this.gensLeft): number {
    if (b === undefined) {
      return 0;
    }
    let v = 0;
    v += this.unitsValue(b.production, self, (r) => this.production(r, gensLeft));
    v += this.unitsValue(b.stock, self, (r) => this.unit(r, gensLeft));
    if (b.standardResource !== undefined) {
      const n = typeof b.standardResource === 'number' ? b.standardResource : b.standardResource.count;
      v += n * 1.5;
    }
    if (b.tr !== undefined) {
      v += this.count(b.tr, self) * this.tr(gensLeft);
    }
    if (b.global !== undefined) {
      const g = b.global;
      if (g.temperature !== undefined) {
        v += Math.min(g.temperature, this.tempSteps) * this.tempStep(gensLeft);
      }
      if (g.oxygen !== undefined) {
        v += Math.min(g.oxygen, this.oxygenSteps) * this.oxygenStep(gensLeft);
      }
      if (g.venus !== undefined) {
        v += Math.min(g.venus, this.venusSteps) * this.venusStep(gensLeft);
      }
    }
    if (b.ocean !== undefined) {
      v += Math.min(b.ocean.count ?? 1, this.oceanSteps) * this.ocean(gensLeft);
    }
    if (b.greenery !== undefined) {
      v += this.greenery(gensLeft);
    }
    if (b.city !== undefined) {
      v += this.city(gensLeft);
    }
    if (b.tile !== undefined) {
      v += 3;
    }
    if (b.drawCard !== undefined) {
      const d = b.drawCard;
      const n = typeof d === 'number' ? d : (d.keep ?? this.count(d.count, self));
      v += n * this.cardDraw(gensLeft) * (typeof d === 'object' && d.pay ? 0.2 : 1);
    }
    if (b.addResources !== undefined) {
      v += this.count(b.addResources, self) * this.resourceOnCard(self);
    }
    if (b.addResourcesToAnyCard !== undefined) {
      const list = Array.isArray(b.addResourcesToAnyCard) ? b.addResourcesToAnyCard : [b.addResourcesToAnyCard];
      for (const a of list) {
        v += this.count(a.count, self) * 1.2;
      }
    }
    if (b.decreaseAnyProduction !== undefined) {
      const d = b.decreaseAnyProduction as {type: UnitName, count: Countable};
      v += this.count(d.count, self) * this.production(d.type, gensLeft) * this.attack();
    }
    if (b.removeAnyPlants !== undefined) {
      v += b.removeAnyPlants * this.unit('plants', gensLeft) * this.attack();
    }
    if (b.spend !== undefined) {
      const s = b.spend;
      for (const r of UNIT_NAMES) {
        const n = (s as Partial<Units>)[r];
        if (typeof n === 'number') {
          v -= n * this.unit(r, gensLeft);
        }
      }
      if (typeof s.resourcesHere === 'number') {
        v -= s.resourcesHere * this.resourceOnCard(self);
      }
      if (typeof s.cards === 'number') {
        v -= s.cards * this.cardDraw(gensLeft);
      }
      if (s.resourceFromAnyCard !== undefined) {
        v -= 1;
      }
    }
    if (b.lose !== undefined) {
      v -= this.unitsValue(b.lose.production ?? undefined, self, (r) => this.production(r, gensLeft));
      v -= this.unitsValue(b.lose.stock ?? undefined, self, (r) => this.unit(r, gensLeft));
    }
    if (b.or !== undefined && b.or.behaviors.length > 0) {
      v += Math.max(...b.or.behaviors.map((o) => this.behavior(o, self, gensLeft)));
    }
    if (b.titaniumValue !== undefined) {
      v += b.titaniumValue * (this.me.titanium + this.me.titaniumProduction * this.annuity(gensLeft)) * 0.8;
    }
    if (b.steelValue !== undefined) {
      v += b.steelValue * (this.me.steel + this.me.steelProduction * this.annuity(gensLeft)) * 0.8;
    }
    if (b.greeneryDiscount !== undefined) {
      v += 3;
    }
    if (b.colonies !== undefined) {
      if (b.colonies.buildColony !== undefined) {
        v += 6 + gensLeft;
      }
      if (b.colonies.addTradeFleet !== undefined) {
        v += 4 * Math.min(gensLeft, 6) / 2;
      }
      if (b.colonies.tradeDiscount !== undefined || b.colonies.tradeOffset !== undefined) {
        v += gensLeft * 0.5;
      }
    }
    if (b.turmoil?.sendDelegates !== undefined) {
      v += this.count(b.turmoil.sendDelegates.count, self) * 2;
    }
    return v;
  }

  /* Value of the VP printed on the card, as M€. */
  private printedVictoryPoints(info: CardInfo, gensLeft: number): number {
    const vp = info.card.victoryPoints;
    if (vp === undefined) {
      return 0;
    }
    if (typeof vp === 'number') {
      return vp * this.vp(gensLeft);
    }
    if (vp === 'special') {
      return this.vp(gensLeft);
    }
    const each = (vp as {each?: number}).each ?? 1;
    const per = (vp as {per?: number}).per ?? 1;
    let n = 0;
    if (vp.resourcesHere !== undefined) {
      // A card that feeds itself with its own action is valued through that action instead.
      if (info.actionBehavior?.addResources !== undefined) {
        return 0;
      }
      n = this.count(info.behavior?.addResources, info) + gensLeft * (info.hasCodedAction ? 0.8 : 0.5);
    } else if (vp.tag !== undefined) {
      n = this.tagCount(vp.tag, info) + gensLeft * 0.3;
    } else if (vp.cities !== undefined) {
      n = this.view.players.reduce((acc, p) => acc + p.citiesCount, 0) + gensLeft * 0.4;
    } else {
      n = 1 + gensLeft * 0.2;
    }
    return n * each / per * this.vp(gensLeft);
  }

  /*
   * Value of using a blue card's action once, on average over the game.
   *
   * Handles the two patterns the naive sum gets wrong: "add a resource here, OR spend N of them for something
   * big" (the big payoff only comes every few uses), and actions that burn a resource the player barely produces.
   */
  public actionPerUse(info: CardInfo, gensLeft = this.gensLeft): number {
    const action = info.actionBehavior;
    if (action === undefined) {
      return 0;
    }
    let perUse: number;
    const branches = action.or?.behaviors;
    if (branches !== undefined) {
      const addRate = Math.max(0, ...branches.map((b) => this.count(b.addResources, info)));
      perUse = Math.max(...branches.map((b) => {
        const spendHere = typeof b.spend?.resourcesHere === 'number' ? b.spend.resourcesHere : 0;
        if (spendHere > 0 && addRate > 0) {
          // Gain without the resource-cost (it's paid for by the "add" uses), spread over the whole cycle.
          const gain = this.behavior(b, info, gensLeft) + spendHere * this.resourceOnCard(info);
          return gain / (spendHere / addRate + 1);
        }
        return this.behavior(b, info, gensLeft);
      }));
    } else {
      perUse = this.behavior(action, info, gensLeft);
    }
    // Actions that burn energy, plants or heat can only run as often as the player makes that resource.
    let availability = 1;
    for (const r of ['energy', 'plants', 'heat', 'steel', 'titanium'] as const) {
      const need = (action.spend as Partial<Units> | undefined)?.[r];
      if (typeof need === 'number' && need > 0) {
        const prod = this.me[`${r === 'plants' ? 'plant' : r}Production` as 'energyProduction'];
        availability = Math.min(availability, Math.max(0.15, prod / need));
      }
    }
    return Math.max(0, perUse) * availability;
  }

  /* Value of a blue card's repeatable action over the rest of the game. */
  private actionValue(info: CardInfo, gensLeft: number): number {
    const uses = 1 + this.annuity(gensLeft);
    if (info.actionBehavior !== undefined) {
      return this.actionPerUse(info, gensLeft) * uses * 0.85;
    }
    if (info.hasCodedAction) {
      return 1.5 * uses * 0.85;
    }
    return 0;
  }

  private tagsValue(info: CardInfo, gensLeft: number): number {
    if (info.type === CardType.EVENT) {
      return 0;
    }
    const scale = this.params.tagWeight * Math.min(1, (gensLeft + 1) / 4);
    return info.tags.reduce((acc, t) => acc + (TAG_VALUES[t] ?? 0.3), 0) * scale;
  }

  private discountValue(info: CardInfo, gensLeft: number): number {
    const d = info.card.cardDiscount;
    if (d === undefined) {
      return 0;
    }
    const list = Array.isArray(d) ? d : [d];
    return list.reduce((acc, x) => acc + x.amount * this.annuity(gensLeft) * (x.tag === undefined ? 2 : 0.7), 0);
  }

  /* Gross value of playing the card right now (or `gensLeft` from the end), before paying for it. */
  public cardValue(info: CardInfo, gensLeft = this.gensLeft): number {
    let v = this.behavior(info.behavior, info, gensLeft);
    v += this.printedVictoryPoints(info, gensLeft);
    v += this.actionValue(info, gensLeft);
    v += this.discountValue(info, gensLeft);
    const tags = this.tagsValue(info, gensLeft);
    v += tags;
    // Code-only effects are invisible to the bot. Assume the designers priced them fairly.
    if (info.behavior === undefined || info.hasCodedPlay || info.hasCodedEffect) {
      v = Math.max(v, info.cost * this.params.fairPrice + tags);
    }
    return v;
  }

  /* Will the card's requirements be met, and roughly when? */
  public requirements(info: CardInfo): RequirementStatus {
    const game = this.view.game;
    let delay = 0;
    let impossible = false;
    const paramDelay = (stepsNeeded: number, stepsLeftOnTrack: number) => {
      if (stepsNeeded <= 0) {
        return 0;
      }
      const share = this.stepsLeft > 0 ? stepsLeftOnTrack / this.stepsLeft : 1;
      return stepsNeeded / Math.max(0.5, this.rate * share);
    };
    for (const r of info.card.requirements as ReadonlyArray<CardRequirementDescriptor>) {
      const max = r.max === true;
      if (r.temperature !== undefined) {
        if (max) {
          impossible ||= game.temperature > r.temperature;
        } else {
          delay = Math.max(delay, paramDelay((r.temperature - game.temperature) / 2, this.tempSteps));
        }
      } else if (r.oxygen !== undefined) {
        if (max) {
          impossible ||= game.oxygenLevel > r.oxygen;
        } else {
          delay = Math.max(delay, paramDelay(r.oxygen - game.oxygenLevel, this.oxygenSteps));
        }
      } else if (r.oceans !== undefined) {
        if (max) {
          impossible ||= game.oceans > r.oceans;
        } else {
          delay = Math.max(delay, paramDelay(r.oceans - game.oceans, this.oceanSteps));
        }
      } else if (r.venus !== undefined) {
        if (max) {
          impossible ||= game.venusScaleLevel > r.venus;
        } else {
          delay = Math.max(delay, paramDelay((r.venus - game.venusScaleLevel) / 2, this.venusSteps));
        }
      } else if (r.tag !== undefined) {
        const need = (r as {count?: number}).count ?? 1;
        const deficit = need - this.tagCount(r.tag);
        if (deficit > 0) {
          delay = Math.max(delay, deficit * 1.5);
          impossible ||= deficit > 4;
        }
      } else if (r.tr !== undefined) {
        delay = Math.max(delay, Math.max(0, r.tr - this.me.terraformRating) / 3);
      } else {
        delay = Math.max(delay, 0.5);
      }
    }
    return {impossible, delay};
  }

  /*
   * Net value of holding this card to play later: value when it becomes playable, minus its cost.
   *
   * Used for buying, drafting, and deciding what to sell.
   */
  public cardPotential(name: CardName | string, cost?: number): number {
    const info = cardInfo(name);
    if (info === undefined) {
      return 0;
    }
    const req = this.requirements(info);
    if (req.impossible || req.delay > this.gensLeft + 0.5) {
      return -10;
    }
    const later = Math.max(0, this.gensLeft - req.delay);
    const value = this.cardValue(info, later);
    // Waiting has a cost: uncertainty, and money tied up.
    const waitPenalty = req.delay > 0 ? 0.9 : 1;
    return value * waitPenalty - (cost ?? info.cost) * this.moneyWeight();
  }

  /* Value of a corporation for the whole game. */
  public corporationValue(name: CardName): number {
    const info = cardInfo(name);
    if (info === undefined) {
      return 0;
    }
    const corp = info.card as ICorporationCard;
    const gens = Math.max(this.gensLeft, 9);
    let v = corp.startingMegaCredits;
    v += this.behavior(info.behavior, info, gens);
    v += this.behavior(corp.firstAction, info, gens);
    v += this.actionValue(info, gens);
    v += this.discountValue(info, gens);
    v += info.tags.reduce((acc, t) => acc + (TAG_VALUES[t] ?? 0.3), 0);
    v += CORP_BONUS[name] ?? 0;
    // Corporations that charge less per card are worth it over a game of ~4 cards bought per generation.
    if (corp.cardCost !== undefined) {
      v += (3 - corp.cardCost) * 4 * gens * 0.5;
    }
    return v;
  }

  /* Value of a prelude, played at the start of the game. */
  public preludeValue(name: CardName): number {
    const info = cardInfo(name);
    if (info === undefined) {
      return 0;
    }
    const gens = Math.max(this.gensLeft, 9);
    let v = this.behavior(info.behavior, info, gens) + this.tagsValue(info, gens);
    if (info.behavior === undefined || info.hasCodedPlay) {
      v = Math.max(v, 18);
    }
    return v;
  }
}
