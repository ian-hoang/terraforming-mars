import {Tag} from '@/common/cards/Tag';
import {CardType} from '@/common/cards/CardType';
import {Color} from '@/common/Color';
import {Units} from '@/common/Units';
import {MAX_MILESTONES, MILESTONE_COST} from '@/common/constants';
import {ClaimedMilestoneModel} from '@/common/models/ClaimedMilestoneModel';
import {FundedAwardModel} from '@/common/models/FundedAwardModel';
import {MilestoneName} from '@/common/ma/MilestoneName';
import {milestoneManifest} from '@/server/milestones/Milestones';
import {Econ} from './econ';

/* What a move changes that milestones and awards count. Stock and production changes are signed. */
export type Effect = {
  tr?: number;
  heat?: number;
  energy?: number;
  steel?: number;
  titanium?: number;
  plants?: number;
  production?: Partial<Units>;
  cities?: number;
  greeneries?: number;
  /* Tiles the bot will own, cities and greeneries included. */
  tiles?: number;
  /* Tags the move puts in play. */
  tags?: ReadonlyArray<Tag>;
  cardsInHand?: number;
  /* Resources added to cards in play. */
  cardResources?: number;
  /* Floaters added to the bot's cards, less those spent. */
  floaters?: number;
  /* The project card played, if any. */
  played?: {type: CardType, requirements: boolean, cost: number};
};

/* Typical progress a player makes on each milestone per generation, in the milestone's own units. */
const MILESTONE_PACE: Partial<Record<MilestoneName, number>> = {
  'Terraformer': 3.5,
  'Mayor': 0.5,
  'Gardener': 0.7,
  'Builder': 1.2,
  'Planner': 2,
  'Diversifier': 0.8,
  'Tactician': 0.8,
  'Polar Explorer': 0.4,
  'Energizer': 0.6,
  'Rim Settler': 0.3,
  'Ecologist': 0.6,
  'Tycoon': 2,
  'Legend': 0.6,
  'Hoverlord': 1,
};

/*
 * Stock players still hold when an award is scored, for each one they hold now, away from the end: heat while the
 * temperature is open, and steel and titanium. All of it is held when the game is sure to end this generation.
 */
const THERMALIST_HELD = 0.1;
const MINER_HELD = 0.35;
/* Growth per generation left of what each unit of steel or titanium production adds to the final stock. */
const MINER_GROWTH = 0.3;

/* Awards forecast from holdings alone: the server's running score already counts the next production phase. */
const FROM_HOLDINGS: ReadonlySet<string> = new Set(['Thermalist', 'Miner', 'Industrialist']);

/* Holdings a player has now that count toward awards: stock and production. */
type Holdings = {
  heat: number;
  energy: number;
  steel: number;
  titanium: number;
  plants: number;
  plantsPerGreenery: number;
  production: Partial<Units>;
};

/*
 * How far apart two players' forecast award scores typically drift in one generation, fitted to bot games against
 * the forecasts below and the bot's own count of generations left.
 */
const AWARD_SPREAD: Partial<Record<string, number>> = {
  'Landlord': 1.9,
  'Banker': 3,
  'Scientist': 0.8,
  'Thermalist': 5.3,
  'Miner': 3.7,
  'Cultivator': 1.4,
  'Magnate': 1.4,
  'Space Baron': 0.5,
  'Excentric': 1.6,
  'Contractor': 1.1,
  'Celebrity': 0.6,
  'Industrialist': 3.5,
  'Desert Settler': 0.9,
  'Estate Dealer': 1,
  'Benefactor': 2.4,
  'Venuphile': 1,
};

const thresholds = new Map<MilestoneName, number | undefined>();

/* Logistic stand-in for a normal distribution's CDF. */
function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/*
 * The races for milestones and awards as the bot sees them from public information: what claiming or funding is
 * worth now, and what a move does to the bot's chances.
 */
export class Race {
  private readonly me: Color;
  /* Chances of finishing first as things stand, by award. */
  private readonly chances = new Map<string, number>();

  constructor(private readonly econ: Econ) {
    this.me = econ.me.color;
  }

  private get milestones(): ReadonlyArray<ClaimedMilestoneModel> {
    return this.econ.view.game.milestones;
  }

  private get awards(): ReadonlyArray<FundedAwardModel> {
    return this.econ.view.game.awards;
  }

  // ---------- Milestones ----------

  /* The score a milestone needs, or undefined when the bot doesn't know it. */
  public static threshold(name: MilestoneName, turmoil: boolean): number | undefined {
    if (name === 'Terraformer') {
      return turmoil ? 26 : 35;
    }
    if (!thresholds.has(name)) {
      const Factory = milestoneManifest.all[name]?.Factory;
      const instance = Factory === undefined ? undefined : new Factory();
      const threshold = (instance as {threshold?: unknown} | undefined)?.threshold;
      thresholds.set(name, typeof threshold === 'number' ? threshold : undefined);
    }
    return thresholds.get(name);
  }

  private slotsLeft(): number {
    return MAX_MILESTONES - this.milestones.filter((m) => m.color !== undefined).length;
  }

  /* Steps `color` still needs on this milestone: 0 when it can claim it, undefined when unknown. */
  private distance(m: ClaimedMilestoneModel, color: Color): number | undefined {
    const s = m.scores.find((x) => x.color === color);
    if (s === undefined) {
      return undefined;
    }
    if (s.claimable) {
      return 0;
    }
    const threshold = Race.threshold(m.name, this.econ.view.game.turmoil !== undefined);
    return threshold === undefined ? undefined : Math.max(1, threshold - s.score);
  }

  /* The closest any opponent is to claiming this milestone, in steps. */
  private opponentDistance(m: ClaimedMilestoneModel): number {
    let best = Infinity;
    for (const o of this.econ.opponents) {
      best = Math.min(best, this.distance(m, o.color) ?? Infinity);
    }
    return best;
  }

  /* True when some opponent can claim one of the open milestones right now. */
  public opponentCanClaim(): boolean {
    return this.slotsLeft() > 0 && this.milestones.some((m) => m.color === undefined && this.opponentDistance(m) === 0);
  }

  /* Net value of claiming a milestone: its 5 VP, keeping an opponent from them, less the 8 M€. */
  public claimValue(name: MilestoneName): number {
    const econ = this.econ;
    const m = this.milestones.find((x) => x.name === name);
    const theirs = m === undefined ? 0 : this.reach(this.opponentDistance(m));
    return 5 * econ.vp() * (1 + econ.attack() * theirs) * econ.params.milestoneWorth - MILESTONE_COST * econ.moneyWeight();
  }

  /* Chance that a player `d` steps from a milestone gets there before the game ends. */
  private reach(d: number, pace = 0.7): number {
    if (d === 0) {
      return 1;
    }
    if (!isFinite(d)) {
      return 0;
    }
    return sigmoid(2 * (this.econ.gensLeft + 0.5 - d / pace));
  }

  /*
   * Chance the bot ends up claiming a milestone from `d` steps away, against an opponent `theirs` steps away.
   *
   * Distances count in generations at the usual pace for that milestone, so one TR toward Terraformer matters far
   * less than one city toward Mayor.
   */
  private chance(name: MilestoneName, d: number, theirs: number, cash: number): number {
    if (d === 0) {
      return cash >= MILESTONE_COST ? 1 : 0.7;
    }
    const pace = MILESTONE_PACE[name] ?? 0.7;
    const race = theirs === 0 ? 0.1 : sigmoid(1.5 * (theirs - d) / pace);
    let slots = 1;
    if (this.slotsLeft() === 1 && this.opponentCanClaim()) {
      slots = 0.3;
    }
    return this.reach(d, pace) * race * slots;
  }

  /* How many steps the effect makes on a milestone, for the bot. */
  private milestoneDelta(name: MilestoneName, e: Effect): number {
    const tags = e.tags ?? [];
    const count = (...wanted: Array<Tag>) => tags.filter((t) => wanted.includes(t) || t === Tag.WILD).length;
    const played = e.played;
    switch (name) {
    case 'Terraformer': return e.tr ?? 0;
    case 'Mayor': return e.cities ?? 0;
    case 'Gardener': return e.greeneries ?? 0;
    case 'Builder': return count(Tag.BUILDING);
    case 'Planner': return e.cardsInHand ?? 0;
    case 'Diversifier': return new Set(tags.filter((t) => t !== Tag.WILD && t !== Tag.EVENT && (this.econ.me.tags[t] ?? 0) === 0)).size;
    case 'Tactician': return played !== undefined && played.requirements && played.type !== CardType.EVENT ? 1 : 0;
    case 'Energizer': return e.production?.energy ?? 0;
    case 'Rim Settler': return count(Tag.JOVIAN);
    case 'Ecologist': return count(Tag.PLANT, Tag.MICROBE, Tag.ANIMAL);
    case 'Tycoon': return played !== undefined && (played.type === CardType.ACTIVE || played.type === CardType.AUTOMATED) ? 1 : 0;
    case 'Legend': return played?.type === CardType.EVENT ? 1 : 0;
    case 'Hoverlord': return e.floaters ?? 0;
    default: return 0;
    }
  }

  /*
   * Value of completing a milestone the bot doesn't hold yet: the claim it can then make at once, less the chance it
   * would have made the claim anyway before an opponent took it. Progress short of completing counts for a
   * `milestoneStep` share of what it adds to that chance.
   *
   * `cashAfter` is the M€ the bot holds once the move is paid for.
   */
  public milestoneProgress(e: Effect, cashAfter: number): number {
    if (this.slotsLeft() <= 0) {
      return 0;
    }
    let v = 0;
    for (const m of this.milestones) {
      if (m.color !== undefined) {
        continue;
      }
      const d = this.distance(m, this.me);
      const made = this.milestoneDelta(m.name, e);
      const share = d !== undefined && made < d ? this.econ.params.milestoneStep : 1;
      if (d === undefined || d === 0 || made <= 0 || share === 0) {
        continue;
      }
      const theirs = this.opponentDistance(m);
      const gain = Math.max(0, this.chance(m.name, Math.max(0, d - made), theirs, cashAfter) - this.chance(m.name, d, theirs, cashAfter));
      v += share * gain * this.claimValue(m.name);
    }
    return v;
  }

  // ---------- Awards ----------

  /*
   * Forecast of the part of an award's final score that comes from the holdings `h`: all of it for the awards on
   * stock and production (Thermalist, Miner, Industrialist), the greeneries from plants for Landlord, 0 otherwise.
   *
   * Production phases still to come: `econ.gensLeft` plus the final one, which lands after the last action, so the
   * production it brings always counts. Away from the end, players spend most of their heat on the temperature while
   * it is open, steel and titanium on cards, and plants on greeneries (tiles for Landlord).
   */
  private future(name: string, h: Holdings): number {
    const m = this.econ.gensLeft;
    // Share of the generations left that still has a production phase before the last action phase.
    const early = Math.min(1, m);
    const prod = h.production;
    const metal = MINER_HELD + (1 - MINER_HELD) * this.econ.lastGenerationChance;
    switch (name) {
    case 'Thermalist': {
      // Energy turns into heat at the next production. What exists before the last action phase may be spent on the
      // temperature; the final production phase adds the heat production and the energy converted then.
      const energyProd = prod.energy ?? 0;
      const heatProd = prod.heat ?? 0;
      const before = h.heat + early * h.energy + m * heatProd + Math.max(0, m - 1) * energyProd;
      const last = heatProd + early * energyProd + (1 - early) * h.energy;
      const held = this.econ.tempSteps === 0 ? 1 : THERMALIST_HELD + (1 - THERMALIST_HELD) * this.econ.lastGenerationChance;
      return held * before + last;
    }
    case 'Miner':
      return metal * (h.steel + h.titanium) + (1 + MINER_GROWTH * m) * ((prod.steel ?? 0) + (prod.titanium ?? 0));
    case 'Industrialist':
      // Energy left at the end has turned into heat; what counts is the last energy production.
      return metal * h.steel + (1 + MINER_GROWTH * m) * (prod.steel ?? 0) + (prod.energy ?? 0);
    case 'Landlord':
      return Math.floor(Math.max(0, h.plants + (m + 1) * (prod.plants ?? 0)) / h.plantsPerGreenery);
    default:
      return 0;
    }
  }

  /* Forecast of the final score of `color` on the award `name`, from public information. */
  public awardForecast(name: string, color: Color): number {
    const a = this.awards.find((x) => x.name === name);
    const score = a?.scores.find((x) => x.color === color)?.score ?? 0;
    const holdings = this.holdings(color);
    if (holdings === undefined) {
      return score;
    }
    return (FROM_HOLDINGS.has(name) ? 0 : score) + this.future(name, holdings);
  }

  /* What the player with `color` holds now that counts toward awards. */
  private holdings(color: Color): Holdings | undefined {
    const p = this.econ.view.players.find((x) => x.color === color);
    if (p === undefined) {
      return undefined;
    }
    return {
      heat: p.heat,
      energy: p.energy,
      steel: p.steel,
      titanium: p.titanium,
      plants: p.plants,
      plantsPerGreenery: this.econ.endGame.plantsPerGreenery(color),
      production: {
        heat: p.heatProduction,
        energy: p.energyProduction,
        steel: p.steelProduction,
        titanium: p.titaniumProduction,
        plants: p.plantProduction,
      },
    };
  }

  /* Change the effect makes to the bot's forecast score on this award. */
  private awardDelta(name: string, e: Effect): number {
    const tags = e.tags ?? [];
    const count = (tag: Tag) => tags.filter((t) => t === tag).length;
    const prod = e.production ?? {};
    const played = e.played;
    const now = this.holdings(this.me);
    let future = 0;
    if (now !== undefined) {
      const production: Partial<Units> = {};
      for (const r of ['heat', 'energy', 'steel', 'titanium', 'plants'] as const) {
        production[r] = (now.production[r] ?? 0) + (prod[r] ?? 0);
      }
      const after: Holdings = {
        heat: now.heat + (e.heat ?? 0),
        energy: now.energy + (e.energy ?? 0),
        steel: now.steel + (e.steel ?? 0),
        titanium: now.titanium + (e.titanium ?? 0),
        plants: now.plants + (e.plants ?? 0),
        plantsPerGreenery: now.plantsPerGreenery,
        production,
      };
      future = this.future(name, after) - this.future(name, now);
    }
    switch (name) {
    case 'Landlord': return (e.tiles ?? 0) + future;
    case 'Thermalist': return future;
    case 'Miner': return future;
    case 'Industrialist': return future;
    case 'Banker': return prod.megacredits ?? 0;
    case 'Scientist': return count(Tag.SCIENCE);
    case 'Cultivator': return e.greeneries ?? 0;
    case 'Magnate': return played?.type === CardType.AUTOMATED ? 1 : 0;
    case 'Space Baron': return count(Tag.SPACE);
    case 'Excentric': return e.cardResources ?? 0;
    case 'Contractor': return count(Tag.BUILDING);
    case 'Celebrity': return played !== undefined && played.cost >= 20 && played.type !== CardType.EVENT ? 1 : 0;
    case 'Desert Settler': return 0.4 * (e.tiles ?? 0);
    case 'Estate Dealer': return 0.5 * (e.tiles ?? 0);
    case 'Benefactor': return e.tr ?? 0;
    case 'Venuphile': return count(Tag.VENUS);
    default: return 0;
    }
  }

  /* Chance the bot finishes first on the award, `extra` points better off than projected. */
  private winChance(a: FundedAwardModel, extra = 0): number {
    let chance = extra === 0 ? this.chances.get(a.name) : undefined;
    if (chance === undefined) {
      chance = this.forecastChance(a, extra);
      if (extra === 0) {
        this.chances.set(a.name, chance);
      }
    }
    return chance;
  }

  private forecastChance(a: FundedAwardModel, extra: number): number {
    const mine = this.awardForecast(a.name, this.me) + extra;
    const others = this.econ.opponents.map((o) => this.awardForecast(a.name, o.color));
    if (others.length === 0) {
      return 1;
    }
    const margin = mine - Math.max(...others);
    const sigma = this.econ.params.awardSpread * (AWARD_SPREAD[a.name] ?? 1.5) * Math.sqrt(0.5 + this.econ.gensLeft);
    return sigmoid(1.7 * margin / sigma);
  }

  /* Chance the bot finishes first on the award `name`, or 0.5 when the game doesn't have it. */
  public awardChance(name: string): number {
    const a = this.awards.find((x) => x.name === name);
    return a === undefined ? 0.5 : this.winChance(a);
  }

  /* Value to the bot of an award being funded, from its chance of finishing first. */
  private stake(p: number): number {
    const econ = this.econ;
    return 5 * econ.vp() * (p - econ.attack() * (1 - p));
  }

  /* Value of funding this award now, before paying for it. */
  public fundValue(name: string): number {
    const a = this.awards.find((x) => x.name === name);
    if (a === undefined || a.color !== undefined) {
      return 0;
    }
    return this.stake(this.winChance(a));
  }

  /* Value of what the effect does to the bot's chances on awards somebody has already funded. */
  public awardImpact(e: Effect): number {
    let v = 0;
    for (const a of this.awards) {
      if (a.color === undefined) {
        continue;
      }
      const delta = this.awardDelta(a.name, e);
      if (delta !== 0) {
        v += this.stake(this.winChance(a, delta)) - this.stake(this.winChance(a));
      }
    }
    return v;
  }
}
