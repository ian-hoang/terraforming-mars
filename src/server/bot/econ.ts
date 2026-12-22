import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {CardModel} from '@/common/models/CardModel';
import {SpaceModel} from '@/common/models/SpaceModel';
import {Units} from '@/common/Units';
import {Tag} from '@/common/cards/Tag';
import {CardType} from '@/common/cards/CardType';
import {CardName} from '@/common/cards/CardName';
import {CardResource} from '@/common/CardResource';
import {SpaceBonus} from '@/common/boards/SpaceBonus';
import {SpaceType} from '@/common/boards/SpaceType';
import {Color} from '@/common/Color';
import {Phase} from '@/common/Phase';
import {
  MAX_OCEAN_TILES,
  MAX_OXYGEN_LEVEL,
  MAX_TEMPERATURE,
  MAX_VENUS_SCALE,
  OCEAN_BONUS,
  PRODUCTION_MINIMUMS,
} from '@/common/constants';
import {Behavior} from '@/server/behavior/Behavior';
import {Countable, CountableUnits} from '@/server/behavior/Countable';
import {CardRequirementDescriptor} from '@/common/cards/CardRequirementDescriptor';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {IPreludeCard} from '@/server/cards/prelude/IPreludeCard';
import {getGlobalParameterTracks, GlobalParameterTracks, GlobalParameterTrackBonus} from '@/server/boards/GlobalParameterTracks';
import {BoardView} from './board';
import {CardInfo, cardInfo} from './cards';
import {Knowledge, OTHER_TAG_RATE, TAG_RATE} from './knowledge';
import {DEFAULT_END_GAME_PARAMS, EndGame} from './endgame';
import {Politics, rulingPolicy} from './politics';
import {ColonyBoard} from './colonies';
import {Territory} from './territory';
import {PolicyId} from '@/common/turmoil/Types';
import lessons from './lessons.json';

/*
 * What experience adds to the bot's own estimate of one thing, in M€.
 *
 * What counts is `early` with most of the game ahead (`LESSON_SPAN` generations left or more), `late` near the end, and
 * a mix of the two in between. In the last generation it fades away: there the bot can work out what a card does.
 */
export type Lesson = {
  /* Added to what playing it is worth. */
  early?: number;
  late?: number;
  /* Added to what holding it to play later is worth, next to a `holdTrust` share of the bot's own estimate. */
  holdEarly?: number;
  holdLate?: number;
  /* Added to what it is worth among the opening choices, on top of the opening book. */
  opening?: number;
};

/*
 * Lessons by the name of what they are about: a card, a corporation, a prelude, a standard project, an award, or a tag
 * (`tagLesson`).
 */
export type Lessons = Readonly<Record<string, Lesson | undefined>>;

/* The names of the lessons about a tag: what one is worth, and what it gains from each one like it already in play. */
export function tagLesson(tag: Tag, about: 'worth' | 'company'): string {
  return `${tag} tag ${about}`;
}

/* Generations left from which a lesson counts as `early` in full. */
export const LESSON_SPAN = 8;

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
   * future income is worth less. 0.88 makes +1 M€ production in generation 1 worth about 6 M€.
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
  /*
   * 1 to use the hand-written values in `Knowledge` for cards whose rules are code-only, 0 to assume such cards
   * are fairly priced.
   */
  knowledge: number;
  /* 1 to let `Picks` choose the opening package, the cards to buy and the draft picks, 0 for the policy's own. */
  picks: number;
  /* Chance that a forecast of "this is the last generation" comes true, when nobody is known to be closing. */
  lastGenerationOdds: number;
  /* Chance that this is the last generation when an opponent could finish the tracks and win. */
  opponentCloseOdds: number;
  /*
   * Generations the bot expects the game to run beyond the end-game model's forecast of how soon the table could
   * finish. Bot games really run 1.2 to 1.5 generations beyond it.
   */
  clockShift: number;
  /* Share of an award's value the bot counts while more than `awardHorizon` generations remain. */
  awardEarly: number;
  /* What 1 influence is worth for the global event that resolves at the end of the generation (Turmoil). */
  influenceValue: number;
  /* Trades the whole table is expected to make at one colony tile per generation (Colonies). */
  colonyTrades: number;
  /* 1 to value a city site by the greeneries the bot can really expect around it, 0 for a flat share of the empty hexes. */
  mapPlanning: number;
  /* Scales what the bot counts for costing opponents map points: greenery slots and city sites taken or spoiled. 0 is off. */
  mapDenial: number;
  /* 1 lets the map terms change what a tile is worth as well as where it goes; 0 uses them only to choose the hex. */
  mapPricing: number;
  /*
   * Share of plant production's worth that does not fade with time, 0 to 1.
   *
   * Greeneries score whenever they come, while income matters less each generation. 0 values plants like income.
   */
  plantPatience: number;
  /*
   * Share of a held card's net worth kept for each generation it must wait before it can be played, 0 to 1.
   *
   * 1 ignores the length of the wait beyond the flat 10% any wait costs.
   */
  waitDiscount: number;
  /*
   * 1 to price a repeatable action use by use, each at the worth of the generation it happens in and only while the
   * track it raises is still open; 0 prices every future use at today's worth.
   */
  actionCurve: number;
  /* 1 to expect VP-per-tag cards to gain tags at that tag's usual pace, 0 for 0.3 tags of any kind per generation. */
  tagPace: number;
  /*
   * Most generations left the bot expects while it makes its opening choices (generation 1 research). 0 is off.
   */
  openingClock: number;
  /*
   * Share of a greenery's worth that 8 plants in stock are counted at.
   *
   * Below 1 for the plants an opponent may remove before they are spent.
   */
  plantWorth: number;
  /*
   * How far the bot moves its own estimate of an opening pick toward the opening book's measured worth, 0 to 1.
   *
   * 0 ignores the book.
   */
  book: number;
  /* Share of their face value steel and titanium are worth in stock: they only pay for some cards. */
  steelRate: number;
  titaniumRate: number;
  /* Multipliers on what 1 production of each resource is worth. */
  megacreditProduction: number;
  steelProduction: number;
  titaniumProduction: number;
  plantProduction: number;
  energyProduction: number;
  heatProduction: number;
  /* Share of a repeatable action's worth the bot counts, for the uses it will miss. */
  actionShare: number;
  /* Multiplier on the chance that an empty hex next to a new city gets a greenery. */
  cityFill: number;
  /* Multipliers on what claiming a milestone and funding an award are worth. */
  milestoneWorth: number;
  awardWorth: number;
  /* Share of the improved chance at a milestone that a move is credited with when it falls short of completing it. */
  milestoneStep: number;
  /* Share of a card's worth that is left when it can't be played at once. */
  waitShare: number;
  /* What each card already picked, or in a hand of more than 6, takes off the next one's appeal. */
  pickStep: number;
  handStep: number;
  /* Share of what an opponent would gain from a card that keeping it away from them is worth in a draft. */
  denial: number;
  /* M€ the opening keeps back from buying cards, for playing them. */
  openingReserve: number;
  /* The end-game model's thresholds for ending the game. See `EndGameParams`. */
  closeMargin: number;
  playOnEdge: number;
  playOnRisk: number;
  /* Multiplier on how far award standings are expected to drift. */
  awardSpread: number;
  /* Share of the bot's own estimate of what holding a card is worth that counts next to a lesson about it, 0 to 1. */
  holdTrust: number;
  /* What experience adds to all of these for particular cards, projects and awards. */
  lessons: Lessons;
};

/* What the position judge taught the bot. Written by bot/teach.ts. */
const LEARNED: Lessons = lessons;

export const DEFAULT_PARAMS: Params = {
  vpEarly: 3,
  vpLate: 11,
  vpDecay: 3,
  cardDraw: 4.2,
  fairPrice: 1.1,
  buyThreshold: 0,
  playThreshold: 0,
  stepsPerPlayer: 1.6,
  attackFactor: 1.05,
  tagWeight: 1,
  discount: 0.88,
  heatDiscount: 0.9,
  awardHorizon: 3,
  holdValue: 0.85,
  knowledge: 1,
  picks: 1,
  lastGenerationOdds: 0.25,
  opponentCloseOdds: 0.65,
  clockShift: 1.5,
  awardEarly: 0.6,
  influenceValue: 2,
  colonyTrades: 0.3,
  mapPlanning: 0,
  mapDenial: 0,
  mapPricing: 0,
  plantPatience: 0,
  waitDiscount: 1,
  actionCurve: 1,
  tagPace: 1,
  openingClock: 0,
  plantWorth: 1,
  book: 0.9,
  steelRate: 0.8,
  titaniumRate: 0.8,
  megacreditProduction: 1,
  steelProduction: 1,
  titaniumProduction: 1,
  plantProduction: 1,
  energyProduction: 1,
  heatProduction: 1,
  actionShare: 0.85,
  cityFill: 1,
  milestoneWorth: 1,
  awardWorth: 1,
  milestoneStep: 0,
  waitShare: 0.9,
  pickStep: 0.5,
  handStep: 0.5,
  denial: 0.5,
  openingReserve: 10,
  closeMargin: DEFAULT_END_GAME_PARAMS.closeMargin,
  playOnEdge: DEFAULT_END_GAME_PARAMS.playOnEdge,
  playOnRisk: DEFAULT_END_GAME_PARAMS.playOnRisk,
  awardSpread: 1,
  holdTrust: 0.4,
  lessons: LEARNED,
};

/* The params that are plain numbers. */
export type Knob = Exclude<keyof Params, 'lessons'>;

type UnitName = keyof Units;
const UNIT_NAMES: ReadonlyArray<UnitName> = ['megacredits', 'steel', 'titanium', 'plants', 'energy', 'heat'];

/* The kinds of tile the bot knows how to price by where it lands. */
export type TileKind = 'greenery' | 'city' | 'ocean' | 'other';

/* Global-parameter steps to raise, and oceans to place. */
export type GlobalRaise = {
  temperature?: number;
  oxygen?: number;
  venus?: number;
  oceans?: number;
};

/* Where the global parameters stand while a raise is being walked up the tracks. */
type TrackState = {temperature: number, oxygen: number, venus: number, oceans: number};

/* Most tags of its own kind that a tag can gain from. */
const MOST_COMPANY = 8;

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

/* A player's production of one standard resource. */
function productionOf(p: PublicPlayerModel, r: UnitName): number {
  switch (r) {
  case 'megacredits': return p.megacreditProduction;
  case 'steel': return p.steelProduction;
  case 'titanium': return p.titaniumProduction;
  case 'plants': return p.plantProduction;
  case 'energy': return p.energyProduction;
  case 'heat': return p.heatProduction;
  }
}

/* The bot's sense of how much things are worth right now, built only from what the player can see. */
export class Econ {
  public readonly me: PublicPlayerModel;
  public readonly opponents: ReadonlyArray<PublicPlayerModel>;
  public readonly board: BoardView;
  public readonly tempSteps: number;
  public readonly oxygenSteps: number;
  public readonly oceanSteps: number;
  public readonly venusSteps: number;
  public readonly stepsLeft: number;
  /* Steps the table makes per generation, estimated. */
  public readonly rate: number;
  /* Production phases still to come, expected. 0 means this is the last generation. */
  public readonly gensLeft: number;
  /* True when this is surely the last generation: money left at the end of it is worth nothing. */
  public readonly lastGeneration: boolean;
  /* Chance that this is the last generation. */
  public readonly lastGenerationChance: number;
  /* The end-game model for this decision: real scores, the game's length, and whether to end it. */
  public readonly endGame: EndGame;
  private readonly tracks: GlobalParameterTracks;
  private readonly bestSites = new Map<TileKind, SpaceModel | undefined>();
  private readonly pricedSites = new Map<TileKind, SpaceModel | undefined>();
  private energyDemandCache: number | undefined;
  private energySinkCache: boolean | undefined;
  private politicsCache: Politics | undefined;
  private coloniesCache: ColonyBoard | undefined;
  private territoryCache: Territory | undefined;
  private bestColonyCache: number | undefined;
  private freeDelegateCache: number | undefined;
  private readonly actionCurveCache = new Map<string, number>();
  private readonly cardValueCache = new Map<string, number>();
  /* The ruling party's policy this generation, unless it doesn't apply to the bot. Undefined without Turmoil. */
  public readonly policy: PolicyId | undefined;

  constructor(public readonly view: PlayerViewModel, public readonly params: Params) {
    const game = view.game;
    this.me = view.thisPlayer;
    this.opponents = view.players.filter((p) => p.color !== view.thisPlayer.color);
    this.board = BoardView.of(game.spaces);
    this.tracks = getGlobalParameterTracks(game.gameOptions.boardName);
    this.tempSteps = Math.max(0, (MAX_TEMPERATURE - game.temperature) / 2);
    this.oxygenSteps = Math.max(0, MAX_OXYGEN_LEVEL - game.oxygenLevel);
    this.oceanSteps = Math.max(0, MAX_OCEAN_TILES - game.oceans);
    this.venusSteps = game.gameOptions.expansions.venus ? Math.max(0, (MAX_VENUS_SCALE - game.venusScaleLevel) / 2) : 0;
    const venusCounts = game.gameOptions.requiresVenusTrackCompletion ? this.venusSteps : 0;
    this.stepsLeft = this.tempSteps + this.oxygenSteps + this.oceanSteps + venusCounts;

    const players = view.players.length;
    const {closeMargin, playOnEdge, playOnRisk} = params;
    this.endGame = new EndGame(view, {...DEFAULT_END_GAME_PARAMS, closeMargin, playOnEdge, playOnRisk});
    if (players === 1) {
      const totalSteps = 19 + 14 + 9 + (game.gameOptions.requiresVenusTrackCompletion ? 15 : 0);
      const elapsed = Math.max(1, game.generation - 1);
      const observed = (totalSteps - this.stepsLeft) / elapsed;
      this.rate = Math.max(params.stepsPerPlayer * 2, observed * 1.15);
      this.gensLeft = Math.max(0, game.lastSoloGeneration - game.generation);
      this.lastGenerationChance = this.gensLeft === 0 ? 1 : 0;
    } else {
      const clock = this.clock(params);
      const opening = params.openingClock > 0 && game.generation === 1 && game.phase === Phase.RESEARCH;
      this.gensLeft = opening ? Math.min(clock.gensLeft, params.openingClock) : clock.gensLeft;
      this.lastGenerationChance = clock.last;
      // The pace that empties the tracks on that schedule; this generation counts as most of one.
      this.rate = Math.max(1, this.stepsLeft / (this.gensLeft + 0.6));
    }
    this.lastGeneration = this.lastGenerationChance >= 1;
    const policy = rulingPolicy(game.turmoil);
    // Zan skips every Reds policy.
    this.policy = policy?.startsWith('r') === true && this.me.tableau.some((c) => c.name === CardName.ZAN) ? undefined : policy;
  }

  /* The Turmoil board and what delegates are worth, or undefined when Turmoil is off. */
  public get politics(): Politics | undefined {
    const turmoil = this.view.game.turmoil;
    if (turmoil === undefined) {
      return undefined;
    }
    this.politicsCache ??= new Politics(this, turmoil);
    return this.politicsCache;
  }

  /* The colony tiles and what trading and building there is worth, or undefined when Colonies is off. */
  public get colonies(): ColonyBoard | undefined {
    if (this.view.game.gameOptions.expansions.colonies !== true) {
      return undefined;
    }
    this.coloniesCache ??= new ColonyBoard(this);
    return this.coloniesCache;
  }

  /* The race for the map: where each player's greeneries will go and what a tile costs the opponents. */
  public get territory(): Territory {
    this.territoryCache ??= new Territory(this);
    return this.territoryCache;
  }

  /* Value of building one colony on the best open tile. */
  public colony(gensLeft = this.gensLeft): number {
    const board = this.colonies;
    if (board === undefined || gensLeft !== this.gensLeft) {
      return 6 + gensLeft;
    }
    this.bestColonyCache ??= board.bestBuild();
    return this.bestColonyCache;
  }

  /*
   * M€ the ruling party charges for one TR step the bot takes right now: 3 M€ while Reds rule.
   *
   * Zero for valuations of later generations (`gensLeft` other than now), when another party may rule.
   */
  private trTax(gensLeft: number): number {
    return this.policy === 'rp01' && gensLeft === this.gensLeft ? 3 * this.moneyWeight() : 0;
  }

  /* What the ruling policy gives for placing a tile of this kind on Mars right now. */
  private tilePolicy(kind: TileKind, gensLeft: number): number {
    if (this.policy === undefined || gensLeft !== this.gensLeft) {
      return 0;
    }
    if (this.policy === 'mp01') {
      return this.unit('steel', gensLeft);
    }
    if (this.policy === 'gp01' && kind === 'greenery') {
      return 4;
    }
    return 0;
  }

  /*
   * Generations left after this one, expected, and the chance that this is the last generation.
   *
   * Built on the end-game model's forecast, moved `clockShift` generations later, since games last longer than the
   * table could manage; a forecast of "this generation" comes true only `lastGenerationOdds` of the time. Certain
   * when the tracks are full or the bot itself is advised to finish them.
   */
  private clock(params: Params): {gensLeft: number, last: number} {
    const e = this.endGame;
    if (this.stepsLeft === 0 || e.shouldClose()) {
      return {gensLeft: 0, last: 1};
    }
    const shift = params.clockShift;
    const forecast = e.generationsLeft();
    let last = 0;
    if (e.opponentCanCloseAndWin()) {
      last = params.opponentCloseOdds;
    } else if (forecast === 0) {
      last = params.lastGenerationOdds;
    }
    // When the game goes on after all, it runs about as long as the forecast says, plus the usual delay.
    const ifNotLast = forecast + (forecast === 0 ? 1 + shift / 2 : shift);
    return {gensLeft: (1 - last) * ifNotLast, last};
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
    const last = this.lastGenerationChance;
    if (last >= 1) {
      return 0;
    }
    const ifNotLast = this.gensLeft / (1 - last);
    return (1 - last) * Math.min(this.params.holdValue, Math.max(0, ifNotLast * 0.8));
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

  // ---------- Global parameters ----------

  /*
   * Value of raising the global parameters from where they stand now, including every track bonus the raise
   * sets off: heat production at -24 C and -20 C, an ocean at 0 C, a temperature step at 8% oxygen, and the
   * Venus bonuses.
   *
   * Steps past the top of a track are worth nothing.
   */
  public globals(raise: GlobalRaise, gensLeft = this.gensLeft): number {
    const g = this.view.game;
    const state: TrackState = {temperature: g.temperature, oxygen: g.oxygenLevel, venus: g.venusScaleLevel, oceans: g.oceans};
    return this.raiseOxygen(state, raise.oxygen ?? 0, gensLeft) +
      this.raiseTemperature(state, raise.temperature ?? 0, gensLeft) +
      this.raiseVenus(state, raise.venus ?? 0, gensLeft) +
      this.placeOceans(state, raise.oceans ?? 0, gensLeft);
  }

  private raiseTemperature(state: TrackState, steps: number, gensLeft: number): number {
    let v = 0;
    for (let i = 0; i < steps && state.temperature < MAX_TEMPERATURE; i++) {
      const from = state.temperature;
      state.temperature += 2;
      v += this.tr(gensLeft) - this.trTax(gensLeft) + this.trackBonuses(state, this.tracks.temperature, from, state.temperature, gensLeft);
    }
    return v;
  }

  private raiseOxygen(state: TrackState, steps: number, gensLeft: number): number {
    let v = 0;
    for (let i = 0; i < steps && state.oxygen < MAX_OXYGEN_LEVEL; i++) {
      const from = state.oxygen;
      state.oxygen += 1;
      v += this.tr(gensLeft) - this.trTax(gensLeft) + this.trackBonuses(state, this.tracks.oxygen, from, state.oxygen, gensLeft);
    }
    return v;
  }

  private raiseVenus(state: TrackState, steps: number, gensLeft: number): number {
    if (!this.view.game.gameOptions.expansions.venus) {
      return 0;
    }
    let v = 0;
    for (let i = 0; i < steps && state.venus < MAX_VENUS_SCALE; i++) {
      const from = state.venus;
      state.venus += 2;
      v += this.tr(gensLeft) - this.trTax(gensLeft) + this.trackBonuses(state, this.tracks.venus, from, state.venus, gensLeft);
    }
    return v;
  }

  private placeOceans(state: TrackState, count: number, gensLeft: number): number {
    let v = 0;
    for (let i = 0; i < count && state.oceans < MAX_OCEAN_TILES; i++) {
      state.oceans += 1;
      v += this.tr(gensLeft) - this.trTax(gensLeft) + this.bestSiteValue('ocean', gensLeft) + this.tilePolicy('ocean', gensLeft);
    }
    return v;
  }

  private trackBonuses(
    state: TrackState,
    thresholds: ReadonlyArray<{value: number, bonus: GlobalParameterTrackBonus}>,
    from: number,
    to: number,
    gensLeft: number): number {
    let v = 0;
    for (const {value, bonus} of thresholds) {
      if (from >= value || to < value) {
        continue;
      }
      switch (bonus) {
      case 'heatproduction': v += this.production('heat', gensLeft); break;
      case 'plant': v += this.production('plants', gensLeft); break;
      case 'drawcard': v += this.cardDraw(gensLeft); break;
      case 'colony': v += this.colony(gensLeft); break;
      case 'tr': v += this.tr(gensLeft) - this.trTax(gensLeft); break;
      case 'ocean': v += this.placeOceans(state, 1, gensLeft); break;
      case 'temperature': v += this.raiseTemperature(state, 1, gensLeft); break;
      }
    }
    return v;
  }

  public tempStep(gensLeft = this.gensLeft): number {
    return this.globals({temperature: 1}, gensLeft);
  }

  public oxygenStep(gensLeft = this.gensLeft): number {
    return this.globals({oxygen: 1}, gensLeft);
  }

  public venusStep(gensLeft = this.gensLeft): number {
    return this.globals({venus: 1}, gensLeft);
  }

  // ---------- Tiles ----------

  /* A greenery on the best site the bot may use: the oxygen step (and what it sets off), its VP, and the site. */
  public greenery(gensLeft = this.gensLeft): number {
    return this.greeneryBase(gensLeft) + this.bestSiteValue('greenery', gensLeft);
  }

  /* A greenery before its site is known. */
  public greeneryBase(gensLeft = this.gensLeft): number {
    return this.globals({oxygen: 1}, gensLeft) + this.vp(gensLeft) + this.tilePolicy('greenery', gensLeft);
  }

  /* A city on the best legal-looking site. */
  public city(gensLeft = this.gensLeft): number {
    return this.bestSiteValue('city', gensLeft) + this.tilePolicy('city', gensLeft);
  }

  /* An ocean on the best free ocean space, with its TR and what the step sets off. */
  public ocean(gensLeft = this.gensLeft): number {
    return this.globals({oceans: 1}, gensLeft);
  }

  /* Checks whether a tile of this kind looks legal on this space, from the public map. */
  private looksLegal(s: SpaceModel, kind: TileKind): boolean {
    if (kind === 'ocean') {
      return s.tileType === undefined && (s.spaceType === SpaceType.OCEAN || s.spaceType === SpaceType.COVE);
    }
    if (!this.board.isEmptyLand(s)) {
      return false;
    }
    if (kind === 'city') {
      return !this.board.adjacent(s.id).some((a) => this.board.isCity(a));
    }
    return true;
  }

  /* Lists the spaces where the bot could put a tile of this kind, as far as the public map shows. */
  public legalSites(kind: TileKind): Array<SpaceModel> {
    const mars = this.view.game.spaces.filter((s) => s.spaceType !== SpaceType.COLONY);
    const sites = mars.filter((s) => this.looksLegal(s, kind));
    if (kind === 'greenery') {
      // Greeneries go next to your own tiles when they can.
      const mine = sites.filter((s) => this.board.adjacent(s.id).some((a) => a.color === this.me.color));
      if (mine.length > 0) {
        return mine;
      }
    }
    return sites;
  }

  /* Finds the legal-looking site the bot would choose for a tile of this kind, or undefined when there's none. */
  public bestSite(kind: TileKind): SpaceModel | undefined {
    if (!this.bestSites.has(kind)) {
      this.bestSites.set(kind, this.argmax(this.legalSites(kind), (s) => this.siteRank(s, kind)));
    }
    return this.bestSites.get(kind);
  }

  /* True when `siteRank` and `siteValue` differ: the map terms are on but only choose the hex. */
  private ranksApart(): boolean {
    return this.params.mapPricing <= 0 && (this.params.mapPlanning > 0 || this.params.mapDenial > 0);
  }

  /*
   * Values a tile of this kind on the legal-looking site where it is worth the most, by `siteValue`. That can be
   * another site than `bestSite` when the map terms only choose the hex, so they leave the tile's worth alone.
   */
  private bestSiteValue(kind: TileKind, gensLeft: number): number {
    let s: SpaceModel | undefined;
    if (this.ranksApart()) {
      if (!this.pricedSites.has(kind)) {
        this.pricedSites.set(kind, this.argmax(this.legalSites(kind), (x) => this.siteValue(x, kind)));
      }
      s = this.pricedSites.get(kind);
    } else {
      s = this.bestSite(kind);
    }
    return s === undefined ? 0 : this.siteValue(s, kind, gensLeft);
  }

  /* The first of `spaces` with the highest `value`, or undefined when there's none. */
  private argmax(spaces: ReadonlyArray<SpaceModel>, value: (s: SpaceModel) => number): SpaceModel | undefined {
    let best: SpaceModel | undefined;
    let bestValue = -Infinity;
    for (const s of spaces) {
      const v = value(s);
      if (v > bestValue) {
        best = s;
        bestValue = v;
      }
    }
    return best;
  }

  /* Values one plant from a space bonus without looking at the board, since pricing greeneries looks at space bonuses. */
  private plantBonusUnit(gensLeft: number): number {
    return ((this.oxygenSteps > 0 ? this.tr(gensLeft) : 0) + this.vp(gensLeft)) / 8 * 0.8;
  }

  /* Values what is printed on a space. */
  private spaceBonusValue(space: SpaceModel, gensLeft: number): number {
    let v = 0;
    for (const bonus of space.bonus) {
      switch (bonus) {
      case SpaceBonus.TITANIUM: v += this.unit('titanium', gensLeft); break;
      case SpaceBonus.STEEL: v += this.unit('steel', gensLeft); break;
      case SpaceBonus.PLANT: v += this.plantBonusUnit(gensLeft); break;
      case SpaceBonus.HEAT: v += this.unit('heat', gensLeft); break;
      case SpaceBonus.DRAW_CARD: v += this.cardDraw(gensLeft); break;
      case SpaceBonus.MEGACREDITS: v += 1; break;
      default: v += 0.5;
      }
    }
    return v;
  }

  /* Estimates the share of the empty land around a city that greeneries will fill before the game ends. */
  private cityFill(gensLeft: number): number {
    return this.params.cityFill * Math.min(0.4, 0.05 + 0.08 * gensLeft);
  }

  /*
   * Values the site itself for a tile of this kind, which is what the tile is worth there: space bonuses, ocean
   * rebates, and the VP the tile scores there (adjacent greeneries for a city, adjacent cities for a greenery).
   *
   * Includes the map terms of `siteRank` only when `mapPricing` is on.
   */
  public siteValue(space: SpaceModel, kind: TileKind, gensLeft = this.gensLeft): number {
    return this.params.mapPricing > 0 ? this.siteRank(space, kind, gensLeft) : this.localSiteValue(space, kind, gensLeft, 0);
  }

  /*
   * Values a tile of this kind on `space` for choosing between sites: `siteValue`, plus, with `mapPlanning` or
   * `mapDenial` on, the greeneries the bot can expect around a city and the map points the tile takes from opponents.
   */
  public siteRank(space: SpaceModel, kind: TileKind, gensLeft = this.gensLeft): number {
    const planning = this.params.mapPlanning;
    const v = this.localSiteValue(space, kind, gensLeft, planning);
    return planning > 0 || this.params.mapDenial > 0 ? v + this.mapValue(space, kind, gensLeft) : v;
  }

  /*
   * Values the site from its own space and neighbours.
   *
   * `planning` is the share of the flat guess at a city's future greeneries that `mapValue` replaces.
   */
  private localSiteValue(space: SpaceModel, kind: TileKind, gensLeft: number, planning: number): number {
    const me: Color = this.me.color;
    let v = this.spaceBonusValue(space, gensLeft);
    for (const adj of this.board.adjacent(space.id)) {
      if (this.board.isOcean(adj)) {
        v += OCEAN_BONUS;
      }
      switch (kind) {
      case 'city':
        if (this.board.isGreenery(adj)) {
          v += this.vp(gensLeft);
        } else if (this.board.isEmptyLand(adj) && planning < 1) {
          v += this.vp(gensLeft) * this.cityFill(gensLeft) * (planning > 0 ? 1 - planning : 1);
        }
        break;
      case 'greenery':
        if (this.board.isCity(adj)) {
          // Greeneries score for the city owner.
          v += adj.color === me ? this.vp(gensLeft) : -this.vp(gensLeft) * this.attack();
        }
        if (adj.color === me) {
          // Keep my territory together.
          v += 0.3;
        }
        break;
      case 'ocean':
        if (adj.color !== undefined && adj.color !== me) {
          // Oceans next to opponents pay them later.
          v -= 0.5;
        }
        break;
      }
    }
    return v;
  }

  /* Values what a tile of this kind on `space` does to the race for the map, beyond the site's own terms. */
  private mapValue(space: SpaceModel, kind: TileKind, gensLeft: number): number {
    const t = this.territory;
    const planning = this.params.mapPlanning;
    const denial = this.opponents.length > 0 ? this.params.mapDenial : 0;
    const attack = this.attack();
    if (kind === 'ocean') {
      // The ocean rebate goes to whoever puts a greenery next to it.
      let share = 0;
      for (const adj of this.board.adjacent(space.id)) {
        if (!this.board.isOpenLand(adj)) {
          continue;
        }
        const theirs = Math.min(1, this.opponents.reduce((acc, p) => acc + t.fillChance(adj, p.color), 0));
        share += planning * t.fillChance(adj, this.me.color) - denial * attack * theirs;
      }
      return OCEAN_BONUS * share;
    }
    let points = 0;
    if (kind === 'city' && planning > 0) {
      points += planning * t.cityGain(space);
    }
    if (denial > 0) {
      points += denial * attack * t.denial(space, kind);
      if (kind === 'greenery') {
        points += denial * t.exposure(space);
      }
    }
    return points * this.vp(gensLeft);
  }

  // ---------- Resources and production ----------

  /* What one unit of a resource in stock is worth. */
  public unit(r: UnitName, gensLeft = this.gensLeft): number {
    switch (r) {
    case 'megacredits': return 1;
    case 'steel': return this.me.steelValue * this.params.steelRate;
    case 'titanium': return this.me.titaniumValue * this.params.titaniumRate;
    case 'plants': return this.greenery(gensLeft) / 8 * this.params.plantWorth;
    case 'heat': return this.heatUnit(gensLeft);
    case 'energy': return this.hasEnergySink() ? Math.max(this.heatUnit(gensLeft), 1) + 0.2 : this.heatUnit(gensLeft) + 0.2;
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

  /* Checks whether a card the bot has played spends energy in its action. */
  private hasEnergySink(): boolean {
    if (this.energySinkCache === undefined) {
      this.energySinkCache = this.me.tableau.some((c) => this.energySpentBy(cardInfo(c.name)) > 0);
    }
    return this.energySinkCache;
  }

  private energySpentBy(info: CardInfo | undefined): number {
    const spend = info?.actionBehavior?.spend?.energy;
    return typeof spend === 'number' ? spend : 0;
  }

  /*
   * Estimates the energy production the bot has a use for beyond making heat: what its actions spend each generation, what
   * the cards in its hand will consume, and a point or two for cards it hasn't drawn yet.
   */
  private energyDemand(gensLeft: number): number {
    if (this.energyDemandCache === undefined) {
      let need = 0;
      for (const c of this.me.tableau) {
        need += this.energySpentBy(cardInfo(c.name));
      }
      let hand = 0;
      for (const c of this.view.cardsInHand) {
        const prod = cardInfo(c.name)?.behavior?.production?.energy;
        if (typeof prod === 'number' && prod < 0) {
          hand -= prod;
        }
      }
      this.energyDemandCache = need + Math.min(hand, 4);
    }
    return this.energyDemandCache + 1 + Math.min(1, gensLeft / 4);
  }

  /* Values one more point of energy production when the bot already makes `level`. */
  private energyProductionUnit(level: number, gensLeft: number): number {
    const heat = this.heatUnit(gensLeft);
    // The first few points power cards and actions; the rest is just next generation's heat.
    const perGen = level < this.energyDemand(gensLeft) ? Math.max(heat, 1) + 0.5 : heat;
    return perGen * this.annuity(gensLeft) * this.params.energyProduction;
  }

  /* What +1 production of a resource is worth over the rest of the game. */
  public production(r: UnitName, gensLeft = this.gensLeft): number {
    if (r === 'energy') {
      return this.energyProductionUnit(this.me.energyProduction, gensLeft);
    }
    const annuity = this.annuity(gensLeft);
    const patience = r === 'plants' ? this.params.plantPatience : 0;
    return this.unit(r, gensLeft) * (annuity + patience * Math.max(0, gensLeft - annuity)) * this.productionScale(r);
  }

  private productionScale(r: Exclude<UnitName, 'energy'>): number {
    switch (r) {
    case 'megacredits': return this.params.megacreditProduction;
    case 'steel': return this.params.steelProduction;
    case 'titanium': return this.params.titaniumProduction;
    case 'plants': return this.params.plantProduction;
    case 'heat': return this.params.heatProduction;
    }
  }

  /* What changing a production by `amount` (negative to lose it) is worth. */
  public productionChange(r: UnitName, amount: number, gensLeft = this.gensLeft): number {
    if (r !== 'energy' || amount === 0) {
      return amount * this.production(r, gensLeft);
    }
    const level = this.me.energyProduction;
    let v = 0;
    if (amount > 0) {
      for (let i = 0; i < amount; i++) {
        v += this.energyProductionUnit(level + i, gensLeft);
      }
    } else {
      for (let i = 1; i <= -amount; i++) {
        v -= this.energyProductionUnit(Math.max(0, level - i), gensLeft);
      }
    }
    return v;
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

  /* The player holding this card in their tableau, if anyone does. */
  public ownerOf(name: CardName): PublicPlayerModel | undefined {
    return this.view.players.find((p) => p.tableau.some((c) => c.name === name));
  }

  private citiesOnMars(color?: Color): number {
    return this.view.game.spaces.filter((s) => this.board.isCity(s) && s.spaceType !== SpaceType.COLONY && (color === undefined || s.color === color)).length;
  }

  /* Most cities next to an empty land space, for tiles that score their neighbours. */
  private bestAdjacentCities(): number {
    let best = 0;
    for (const s of this.view.game.spaces) {
      if (this.board.isEmptyLand(s)) {
        best = Math.max(best, this.board.adjacent(s.id).filter((a) => this.board.isCity(a)).length);
      }
    }
    return best;
  }

  /* Best guess at what a Countable will evaluate to when the card is played, following the server's Counter. */
  public count(c: Countable | undefined, self?: CardInfo): number {
    if (c === undefined) {
      return 0;
    }
    if (typeof c === 'number') {
      return c;
    }
    const players = this.view.players;
    let n = 0;
    if (c.tag !== undefined) {
      const tags = Array.isArray(c.tag) ? c.tag : [c.tag];
      for (const t of tags) {
        if (c.others !== true) {
          n += this.tagCount(t, self);
        }
        if (c.all === true || c.others === true) {
          n += this.opponents.reduce((acc, p) => acc + (p.tags[t] ?? 0), 0);
        }
      }
    }
    if (c.cities !== undefined) {
      const color = c.all === false ? this.me.color : undefined;
      if (c.nextToThis !== undefined) {
        n += this.bestAdjacentCities() * 0.5;
      } else if (c.cities.where === 'onmars') {
        n += this.citiesOnMars(color);
      } else {
        n += color === undefined ? players.reduce((acc, p) => acc + p.citiesCount, 0) : this.me.citiesCount;
      }
    }
    if (c.oceans !== undefined) {
      n += this.view.game.oceans;
    }
    if (c.greeneries !== undefined) {
      n += this.view.game.spaces.filter((s) => this.board.isGreenery(s) && (c.all !== false || s.color === this.me.color)).length;
    }
    if (c.colonies !== undefined) {
      n += c.all === true ? players.reduce((acc, p) => acc + p.coloniesCount, 0) : this.me.coloniesCount;
    }
    if (c.eventsPlayed !== undefined) {
      n += c.all === true ? players.reduce((acc, p) => acc + (p.tags[Tag.EVENT] ?? 0), 0) : (this.me.tags[Tag.EVENT] ?? 0);
    }
    if (c.floaters !== undefined) {
      n += this.resourcesOfType(this.me, CardResource.FLOATER).reduce((acc, x) => acc + (x.card.resources ?? 0), 0);
    }
    if (c.resourcesHere !== undefined && self !== undefined) {
      n += this.me.tableau.find((x) => x.name === self.name)?.resources ?? 0;
    }
    n *= c.each ?? 1;
    if (c.per !== undefined) {
      n = Math.floor(n / c.per);
    }
    return n;
  }

  /* A player's played cards that hold this kind of resource. */
  public resourcesOfType(player: PublicPlayerModel, type: CardResource): Array<{card: CardModel, info: CardInfo}> {
    const result: Array<{card: CardModel, info: CardInfo}> = [];
    for (const card of player.tableau) {
      const info = cardInfo(card.name);
      if (info !== undefined && info.card.resourceType === type) {
        result.push({card, info});
      }
    }
    return result;
  }

  private unitsValue(units: Partial<CountableUnits> | undefined, self: CardInfo | undefined, each: (r: UnitName, amount: number) => number): number {
    if (units === undefined) {
      return 0;
    }
    let v = 0;
    for (const r of UNIT_NAMES) {
      const amount = this.count(units[r], self);
      if (amount !== 0) {
        v += each(r, amount);
      }
    }
    return v;
  }

  /*
   * What a resource (animal, microbe, floater...) on this card is worth.
   *
   * Resources that score VP are worth their VP. On a card whose action turns its resources into something, each
   * one is worth a share of that conversion, less than the conversion itself so that converting beats hoarding.
   */
  public resourceOnCard(self: CardInfo | undefined, gensLeft = this.gensLeft): number {
    if (self === undefined) {
      return 1;
    }
    let v = 1;
    const vp = self.card.victoryPoints;
    if (typeof vp === 'object' && vp.resourcesHere !== undefined) {
      const each = vp.each ?? 1;
      const per = vp.per ?? 1;
      v = this.vp(gensLeft) * each / per;
    }
    const action = self.actionBehavior;
    if (action !== undefined) {
      for (const branch of action.or?.behaviors ?? [action]) {
        const spend = branch.spend?.resourcesHere;
        if (typeof spend === 'number' && spend > 0) {
          const gain = this.behavior({...branch, spend: undefined}, undefined, gensLeft);
          v = Math.max(v, 0.8 * gain / (spend + 1));
        }
      }
    }
    return v;
  }

  /* Value to me of a removal from a card: positive when it hurts an opponent, negative when it hurts me. */
  public removalValue(card: CardModel, count: number, gensLeft = this.gensLeft): number {
    const info = cardInfo(card.name);
    const lost = Math.min(count, card.resources ?? count) * this.resourceOnCard(info, gensLeft);
    const owner = this.ownerOf(card.name);
    if (owner === undefined || owner.color === this.me.color) {
      return -lost;
    }
    return lost * this.attack();
  }

  /* Value of taking resources off some card, given who actually has cards to take them from. */
  private removeFromAnyCard(r: NonNullable<Behavior['removeResourcesFromAnyCard']>, self: CardInfo | undefined, gensLeft: number): number {
    const count = this.count(r.count ?? 1, self);
    const source = r.source ?? 'self';
    const best = (players: ReadonlyArray<PublicPlayerModel>) => {
      const values = players.flatMap((p) => this.resourcesOfType(p, r.type))
        .filter((x) => (x.card.resources ?? 0) >= count)
        .map((x) => this.removalValue(x.card, count, gensLeft));
      return values.length === 0 ? undefined : Math.max(...values);
    };
    if (source !== 'self') {
      const hit = best(this.opponents);
      if (hit !== undefined) {
        return hit;
      }
      if (this.opponents.length === 0) {
        return 0;
      }
    }
    if (source !== 'opponents') {
      return best([this.me]) ?? 0;
    }
    return 0;
  }

  /* Value of lowering someone's production: an attack when an opponent can take it, a loss when only I can. */
  private decreaseAnyProduction(type: UnitName, count: number, gensLeft: number): number {
    if (this.opponents.length === 0) {
      return 0;
    }
    const canTake = (p: PublicPlayerModel) =>
      productionOf(p, type) - PRODUCTION_MINIMUMS[type] >= count && p.protectedProduction?.[type] !== 'on';
    if (this.opponents.some(canTake)) {
      return count * this.production(type, gensLeft) * this.attack();
    }
    if (canTake(this.me)) {
      return this.productionChange(type, -count, gensLeft);
    }
    return 0;
  }

  /* Value of taking plants from some opponent. */
  private removeAnyPlants(count: number, gensLeft: number): number {
    const most = Math.max(0, ...this.opponents.filter((p) => p.protectedResources?.plants !== 'on').map((p) => p.plants));
    return Math.min(count, most) * this.unit('plants', gensLeft) * this.attack();
  }

  /* Value of adding resources to some card of mine. */
  private addToAnyCard(count: number, type: CardResource | undefined, self: CardInfo | undefined, excludeThis: boolean, gensLeft: number): number {
    if (type === undefined) {
      return count * 1.2;
    }
    const targets = this.resourcesOfType(this.me, type).map((x) => x.info);
    if (self !== undefined && !excludeThis && self.card.resourceType === type && !targets.some((t) => t.name === self.name)) {
      targets.push(self);
    }
    if (targets.length === 0) {
      return 0;
    }
    return count * Math.max(...targets.map((t) => this.resourceOnCard(t, gensLeft)));
  }

  /* Value of executing a behavior once, right now. */
  public behavior(b: Behavior | undefined, self?: CardInfo, gensLeft = this.gensLeft): number {
    if (b === undefined) {
      return 0;
    }
    let v = 0;
    v += this.unitsValue(b.production, self, (r, n) => this.productionChange(r, n, gensLeft));
    v += this.unitsValue(b.stock, self, (r, n) => n * this.unit(r, gensLeft));
    if (b.standardResource !== undefined) {
      const n = typeof b.standardResource === 'number' ? b.standardResource : b.standardResource.count;
      v += n * 1.5;
    }
    if (b.tr !== undefined) {
      v += this.count(b.tr, self) * (this.tr(gensLeft) - this.trTax(gensLeft));
    }
    const raise: GlobalRaise = {
      temperature: Math.max(0, b.global?.temperature ?? 0),
      oxygen: Math.max(0, b.global?.oxygen ?? 0),
      venus: Math.max(0, b.global?.venus ?? 0),
      oceans: b.ocean !== undefined ? b.ocean.count ?? 1 : 0,
    };
    if (b.greenery !== undefined) {
      // The greenery's oxygen step joins the walk up the tracks, so bonuses aren't counted twice.
      raise.oxygen = (raise.oxygen ?? 0) + 1;
      v += this.vp(gensLeft) + this.bestSiteValue('greenery', gensLeft) + this.tilePolicy('greenery', gensLeft);
    }
    v += this.globals(raise, gensLeft);
    if (b.city !== undefined) {
      if (b.city.space !== undefined) {
        const space = this.board.get(b.city.space);
        v += space === undefined || space.spaceType === SpaceType.COLONY ? 1 : this.siteValue(space, 'city', gensLeft);
      } else {
        v += this.city(gensLeft);
      }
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
      v += this.count(b.addResources, self) * this.resourceOnCard(self, gensLeft);
    }
    if (b.addResourcesToAnyCard !== undefined) {
      const list = Array.isArray(b.addResourcesToAnyCard) ? b.addResourcesToAnyCard : [b.addResourcesToAnyCard];
      for (const a of list) {
        v += this.addToAnyCard(this.count(a.count, self), a.type, self, a.excludeThis === true, gensLeft);
      }
    }
    if (b.removeResourcesFromAnyCard !== undefined) {
      v += this.removeFromAnyCard(b.removeResourcesFromAnyCard, self, gensLeft);
    }
    if (b.decreaseAnyProduction !== undefined) {
      const d = b.decreaseAnyProduction;
      v += this.decreaseAnyProduction(d.type, d.count, gensLeft);
    }
    if (b.removeAnyPlants !== undefined) {
      v += this.removeAnyPlants(b.removeAnyPlants, gensLeft);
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
        v -= s.resourcesHere * this.resourceOnCard(self, gensLeft);
      }
      if (typeof s.cards === 'number') {
        v -= s.cards * this.cardDraw(gensLeft);
      }
      if (s.resourceFromAnyCard !== undefined) {
        v -= 1;
      }
    }
    if (b.lose !== undefined) {
      v -= this.unitsValue(b.lose.production ?? undefined, self, (r, n) => -this.productionChange(r, -n, gensLeft));
      v -= this.unitsValue(b.lose.stock ?? undefined, self, (r, n) => n * this.unit(r, gensLeft));
    }
    if (b.or !== undefined && b.or.behaviors.length > 0) {
      v += Math.max(...b.or.behaviors.map((o) => this.behavior(o, self, gensLeft)));
    }
    if (b.titaniumValue !== undefined) {
      v += b.titaniumValue * this.expectedMetal('titanium', gensLeft) * 0.8;
    }
    if (b.steelValue !== undefined) {
      v += b.steelValue * this.expectedMetal('steel', gensLeft) * 0.8;
    }
    if (b.greeneryDiscount !== undefined) {
      v += 3;
    }
    if (b.colonies !== undefined) {
      if (b.colonies.buildColony !== undefined) {
        v += this.colony(gensLeft);
      }
      if (b.colonies.addTradeFleet !== undefined) {
        const board = this.colonies;
        v += board === undefined ? 4 * Math.min(gensLeft, 6) / 2 : board.fleetValue(gensLeft) * b.colonies.addTradeFleet;
      }
      if (b.colonies.tradeDiscount !== undefined || b.colonies.tradeOffset !== undefined) {
        v += gensLeft * 0.5;
      }
    }
    if (b.turmoil?.sendDelegates !== undefined) {
      v += this.freeDelegates(this.count(b.turmoil.sendDelegates.count, self));
    }
    return v;
  }

  /* Value of free delegates a card sends: the best party for them now, or 2 M€ each without a board to read. */
  private freeDelegates(count: number): number {
    const politics = this.politics;
    if (politics === undefined) {
      return count * 2;
    }
    this.freeDelegateCache ??= politics.bestFreeSend(1);
    return this.freeDelegateCache + (count - 1) * 2;
  }

  /*
   * Steel or titanium the bot will spend over the rest of the game: what it has, what it produces, and some
   * from space bonuses and cards it hasn't played yet.
   */
  private expectedMetal(r: 'steel' | 'titanium', gensLeft: number): number {
    const stock = r === 'steel' ? this.me.steel : this.me.titanium;
    const prod = r === 'steel' ? this.me.steelProduction : this.me.titaniumProduction;
    const trickle = r === 'steel' ? 0.8 : 0.5;
    return stock + (prod + trickle) * this.annuity(gensLeft);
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
    const each = vp.each ?? 1;
    const per = vp.per ?? 1;
    let n = 0;
    if (vp.resourcesHere !== undefined) {
      // A card that feeds itself with its own action is valued through that action instead.
      if (info.actionBehavior?.addResources !== undefined) {
        return 0;
      }
      n = this.count(info.behavior?.addResources, info) + gensLeft * (info.hasCodedAction ? 0.8 : 0.5);
    } else if (vp.tag !== undefined) {
      const pace = this.params.tagPace > 0 ? TAG_RATE[vp.tag] ?? OTHER_TAG_RATE : 0.3;
      n = this.tagCount(vp.tag, info) + gensLeft * pace;
    } else if (vp.cities !== undefined) {
      if (vp.nextToThis !== undefined) {
        n = this.bestAdjacentCities() * 0.5 + gensLeft * 0.05;
      } else {
        n = this.view.players.reduce((acc, p) => acc + p.citiesCount, 0) + gensLeft * 0.4;
      }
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
          const gain = this.behavior({...b, spend: undefined}, info, gensLeft);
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
      if (this.params.actionCurve > 0) {
        return this.actionCurveValue(info, info.actionBehavior, gensLeft) * this.params.actionShare;
      }
      return this.actionPerUse(info, gensLeft) * uses * this.params.actionShare;
    }
    if (info.hasCodedAction) {
      return 1.5 * uses * this.params.actionShare;
    }
    return 0;
  }

  /*
   * Discounted sum of one use of `action` in each generation left, each priced at that generation's worth.
   *
   * Uses stop once the track the action raises is expected to close.
   */
  private actionCurveValue(info: CardInfo, action: Behavior, gensLeft: number): number {
    const key = `${info.name}|${gensLeft}`;
    const cached = this.actionCurveCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const window = this.actionWindow(info, action);
    const r = this.params.discount;
    let v = 0;
    for (let k = 0; k <= Math.floor(gensLeft) && k < window; k++) {
      v += Math.pow(r, k) * this.actionPerUse(info, gensLeft - k);
    }
    this.actionCurveCache.set(key, v);
    return v;
  }

  /*
   * Generations `action` stays useful: until the table, helped by this action once a generation, closes the tracks it raises.
   *
   * Infinity when it raises no track; 0 when a track it raises is already closed.
   */
  private actionWindow(info: CardInfo, action: Behavior): number {
    const branches = action.or?.behaviors ?? [action];
    const addRate = Math.max(0, ...branches.map((b) => this.count(b.addResources, info)));
    let window = Infinity;
    for (const b of branches) {
      const spendHere = typeof b.spend?.resourcesHere === 'number' ? b.spend.resourcesHere : 0;
      // A branch paid for by resources the other branches add runs once every few uses.
      const stepsPerUse = action.or !== undefined && spendHere > 0 && addRate > 0 ? 1 / (spendHere / addRate + 1) : 1;
      const tracks: Array<number> = [];
      if (b.ocean !== undefined) {
        tracks.push(this.oceanSteps);
      }
      if (b.greenery !== undefined || (b.global?.oxygen ?? 0) > 0) {
        tracks.push(this.oxygenSteps);
      }
      if ((b.global?.temperature ?? 0) > 0) {
        tracks.push(this.tempSteps);
      }
      if ((b.global?.venus ?? 0) > 0) {
        tracks.push(this.venusSteps);
      }
      for (const steps of tracks) {
        const tablePace = this.stepsLeft > 0 ? this.rate * steps / this.stepsLeft : 0;
        window = Math.min(window, steps > 0 ? steps / (tablePace + stepsPerUse) : 0);
      }
    }
    return window;
  }

  private tagsValue(info: CardInfo, gensLeft: number): number {
    if (info.type === CardType.EVENT) {
      return 0;
    }
    const scale = this.params.tagWeight * Math.min(1, (gensLeft + 1) / 4);
    let v = 0;
    for (const t of info.tags) {
      v += (TAG_VALUES[t] ?? 0.3) * scale + this.lesson(tagLesson(t, 'worth'), gensLeft) +
        Math.min(MOST_COMPANY, this.me.tags[t] ?? 0) * this.lesson(tagLesson(t, 'company'), gensLeft);
    }
    return v;
  }

  private discountValue(info: CardInfo, gensLeft: number): number {
    const d = info.card.cardDiscount;
    if (d === undefined) {
      return 0;
    }
    const list = Array.isArray(d) ? d : [d];
    return list.reduce((acc, x) => acc + x.amount * this.annuity(gensLeft) * (x.tag === undefined ? 2 : 0.7), 0);
  }

  /* True when everything the card does is declared as data the bot can read. */
  public isReadable(info: CardInfo): boolean {
    return !info.hasCodedPlay && !info.hasCodedEffect && !info.hasCodedAction;
  }

  /* Gross value of playing the card right now (or `gensLeft` from the end), before paying for it. */
  public cardValue(info: CardInfo, gensLeft = this.gensLeft): number {
    return this.ownValue(info, gensLeft) + this.lesson(info.name, gensLeft);
  }

  /* The same by the bot's own reckoning, without the lessons about the card. */
  private ownValue(info: CardInfo, gensLeft: number): number {
    const key = `${info.name}|${gensLeft}`;
    let value = this.cardValueCache.get(key);
    if (value === undefined) {
      value = this.appraise(info, gensLeft);
      this.cardValueCache.set(key, value);
    }
    return value;
  }

  /* M€ experience adds to what playing the card, buying the project or funding the award `name` is worth. */
  public lesson(name: string, gensLeft = this.gensLeft): number {
    const lesson = this.params.lessons[name];
    if (lesson === undefined) {
      return 0;
    }
    return Econ.between(lesson.early, lesson.late, gensLeft);
  }

  /* What a lesson says with `gensLeft` to go, between what it says early and late in the game. */
  private static between(early = 0, late = 0, gensLeft: number): number {
    const ahead = Econ.ahead(gensLeft, LESSON_SPAN);
    return (ahead * early + (1 - ahead) * late) * Econ.ahead(gensLeft, 1);
  }

  /* How much of the next `span` generations is still to come, 0 to 1. */
  private static ahead(gensLeft: number, span: number): number {
    return Math.max(0, Math.min(1, gensLeft / span));
  }

  /* The bot's own estimate of `cardValue`, before experience has its say. */
  private appraise(info: CardInfo, gensLeft: number): number {
    let v = this.behavior(info.behavior, info, gensLeft);
    v += this.printedVictoryPoints(info, gensLeft);
    v += this.actionValue(info, gensLeft);
    v += this.discountValue(info, gensLeft);
    const tags = this.tagsValue(info, gensLeft);
    const known = this.params.knowledge > 0 ? Knowledge.card(info, this, gensLeft) : undefined;
    if (known !== undefined) {
      return known.whole ? known.value + tags : v + tags + known.value;
    }
    v += tags;
    // Code-only effects are invisible to the bot. Assume the designers priced them fairly, for a game that
    // still has time to pay them back.
    if (!this.isReadable(info)) {
      const fade = Math.min(1, gensLeft / 2);
      v = Math.max(v, info.cost * this.params.fairPrice * fade + tags);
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
        const need = r.count ?? 1;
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
    // Production the card takes away has to be there first (energy for Strip Mine, Open City and the like).
    const prod = info.behavior?.production;
    if (prod !== undefined) {
      for (const r of UNIT_NAMES) {
        const n = prod[r];
        if (typeof n !== 'number' || n >= 0) {
          continue;
        }
        const deficit = -n - (productionOf(this.me, r) - PRODUCTION_MINIMUMS[r]);
        if (deficit > 0) {
          delay = Math.max(delay, 1 + deficit);
          impossible ||= deficit > 3;
        }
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
    return this.heldValue(info, later, cost ?? info.cost, req.delay);
  }

  /*
   * Net value of holding a card that can be played in `delay` generations, with `gensLeft` still to come then, for
   * `cost` M€.
   *
   * Waiting has a cost: uncertainty, and money tied up. A gain shrinks by `waitDiscount` for every generation of the
   * wait; a loss stays whole.
   */
  public heldValue(info: CardInfo, gensLeft: number, cost: number, delay: number): number {
    const {waitShare, waitDiscount, holdTrust, lessons} = this.params;
    const lesson = lessons[info.name];
    const known = lesson?.holdEarly !== undefined;
    const net = (known ? this.ownValue(info, gensLeft) : this.cardValue(info, gensLeft)) * (delay > 0 ? waitShare : 1) - cost * this.moneyWeight();
    const own = net > 0 ? net * Math.pow(waitDiscount, delay) : net;
    if (!known) {
      return own;
    }
    const trust = 1 - (1 - holdTrust) * Econ.ahead(this.gensLeft, 1);
    return trust * own + Econ.between(lesson.holdEarly, lesson.holdLate, this.gensLeft);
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
    const known = this.params.knowledge > 0 ? Knowledge.corporation(name, this) : undefined;
    v += known ?? CORP_BONUS[name] ?? 0;
    // Corporations that charge less per card are worth it over a game of ~4 cards bought per generation.
    if (corp.cardCost !== undefined) {
      v += (3 - corp.cardCost) * 4 * gens * 0.5;
    }
    return v;
  }

  /*
   * Value of a prelude, net of any M€ it charges.
   *
   * Priced as played at the start of the game, or, when `late`, as played now (as Board of Directors does). The
   * start-of-game estimates for preludes whose effects only code knows shrink with the generations left.
   */
  public preludeValue(name: CardName, late = false): number {
    const info = cardInfo(name);
    if (info === undefined) {
      return 0;
    }
    const gens = late ? this.gensLeft : Math.max(this.gensLeft, 9);
    const scale = late ? Math.min(1, this.gensLeft / 9) : 1;
    const tags = this.tagsValue(info, gens);
    let v = this.behavior(info.behavior, info, gens) + tags;
    const known = this.params.knowledge > 0 ? Knowledge.prelude(info, this) : undefined;
    if (known?.whole === true) {
      // A whole-card value already accounts for any M€ the prelude charges.
      return known.value * scale + tags;
    }
    if (known !== undefined) {
      v += known.value * scale;
    } else if (!this.isReadable(info)) {
      v = Math.max(v, 18 * scale);
    }
    // Preludes like Business Empire charge M€ up front. Positive amounts are already in `behavior.stock`.
    if (info.behavior?.stock?.megacredits === undefined) {
      v += (info.card as IPreludeCard).startingMegaCredits ?? 0;
    }
    return v;
  }
}
