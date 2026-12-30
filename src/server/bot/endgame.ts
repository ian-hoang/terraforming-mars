import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {SpaceModel} from '@/common/models/SpaceModel';
import {CardModel} from '@/common/models/CardModel';
import {FundedAwardModel} from '@/common/models/FundedAwardModel';
import {PlayerInputModel} from '@/common/models/PlayerInputModel';
import {Message} from '@/common/logs/Message';
import {Color} from '@/common/Color';
import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Tag} from '@/common/cards/Tag';
import {CITY_TILES, GREENERY_TILES, OCEAN_TILES, TileType} from '@/common/TileType';
import {GlobalParameterMaximums, getGlobalParameterMaximums} from '@/common/boards/GlobalParameterMaximums';
import {AWARD_COSTS, HEAT_FOR_TEMPERATURE, MAX_AWARDS, MAX_MILESTONES, MILESTONE_COST} from '@/common/constants';
import {CountableVictoryPoints} from '@/common/cards/CountableVictoryPoints';
import {GlobalParameterTracks, getGlobalParameterTracks} from '@/server/boards/GlobalParameterTracks';
import {BoardView} from './board';
import {CardInfo, cardInfo} from './cards';

/* Knobs of the end-game model. Prices are in M€, points in VP. */
export type EndGameParams = {
  /* M€ a player pays for 1 VP late in the game when it turns spare income into points with cards and projects. */
  vpPrice: number;
  /* M€ an opponent pays per VP for cards in its hidden hand during the last generation. */
  hiddenCardPrice: number;
  /* VP an opponent can add per hidden card in hand during the last generation, at most. */
  hiddenCardVp: number;
  /* Lead in VP, after everyone's last-generation gain, that the bot wants before it ends the game. */
  closeMargin: number;
  /* Expected VP the bot must gain per extra generation, against the field, before it prefers to play on. */
  playOnEdge: number;
  /*
   * How much an extra generation adds to the uncertainty of the final margin, as a share of the margin. Playing on
   * only pays when the expected gain beats it: with a known margin and one more generation of noise the win chance
   * rises only if the gain exceeds about (√2 - 1) of the margin.
   */
  playOnRisk: number;
  /* Generation from which a player that can end the game alone always does, whatever the score. */
  hardStop: number;
  /* Generation from which a hoarding leader always ends the game (see `EndGame.closeAdvice`). */
  valveGeneration: number;
  /*
   * Clock mechanics. The generation the table can afford to finish in, it spends up to `endSpend` of a generation's
   * income plus `stockSpend` of its savings on the tracks. Before that, it turns `paceSpend` of its income into steps
   * at `stepPrice` M€ each, on top of its heat and plant production.
   */
  endSpend: number;
  stockSpend: number;
  paceSpend: number;
  stepPrice: number;
};

export const DEFAULT_END_GAME_PARAMS: EndGameParams = {
  vpPrice: 10,
  hiddenCardPrice: 9,
  hiddenCardVp: 1,
  closeMargin: 2,
  playOnEdge: 2,
  playOnRisk: 0.4,
  hardStop: 20,
  valveGeneration: 12,
  endSpend: 1,
  stockSpend: 0.1,
  paceSpend: 0.6,
  stepPrice: 14,
};

/* Standard project prices. */
const ASTEROID = 14;
const AQUIFER = 18;
const GREENERY = 23;
const CITY = 25;
const AIR_SCRAPPING = 15;
/* The least M€ one step from a standard project can cost: the asteroid, less Standard Technology's 3 M€. */
const LEAST_STEP_PRICE = ASTEROID - 3;

/* One player's score as the game stands now, by source, built from public information only. */
export type ScoreEstimate = {
  color: Color;
  terraformRating: number;
  milestones: number;
  awards: number;
  greenery: number;
  city: number;
  /* VP printed on played cards, including per-resource, per-tag, per-city and adjacency forms. */
  cards: number;
  total: number;
};

/* What a player can do to the global parameters this generation from what it visibly holds. */
export type FinishEstimate = {
  /* Global steps (including track bonuses) the player can complete this generation. */
  steps: number;
  /* M€ (and M€-like heat) those steps cost. */
  spent: number;
  /* M€ the player needs to finish every open track alone this generation; Infinity when it cannot. */
  finishCost: number;
  /* True when the player can complete every open track by itself this generation. */
  canFinish: boolean;
};

/* What the whole table can do to the tracks this generation, from visible holdings. Players that passed don't count. */
export type TablePlan = {
  /* Steps everyone's heat and plants complete. */
  free: number;
  /* Steps the table completes with heat, plants and then everyone's M€, one player after another. */
  steps: number;
  /* M€ the table needs, at standard project prices, to finish every track after the free steps. */
  finishCost: number;
  /* M€ the table holds (heat included for Helion). */
  money: number;
};

/* The bot's end-of-game decision, with the numbers behind it. */
export type CloseAdvice = {
  /* True when the bot should finish the global parameters this generation. */
  close: boolean;
  /*
   * Why: `ahead` (wins by closing and playing on gains nothing), `valve` (the safety valve against stand-offs),
   * `hardStop` (the game has gone on far too long), `playOn` (ahead, but a longer game pays more), `behind`
   * (closing would lose), or `cannot` (the bot cannot finish alone).
   */
  reason: 'ahead' | 'valve' | 'hardStop' | 'playOn' | 'behind' | 'cannot';
  /* My final score minus the best opponent's, if I finish the game now and everyone spends sensibly. NaN for `cannot`. */
  margin: number;
  /* VP per extra generation my engine makes beyond the best opponent's. */
  playOnGain: number;
};

/* A way for one player to finish every track this generation. */
type Closing = {
  /* Its final score minus the best opponent's. */
  margin: number;
  /* Most times it turns heat into temperature. It pays for the other steps. */
  heatSteps: number;
};

/* Steps to raise each global parameter by, and oceans to place. */
export type Raise = {
  temperature?: number;
  oxygen?: number;
  oceans?: number;
  venus?: number;
};

/* Levels of the global parameters. Temperature in °C, oxygen in %, oceans as tiles, Venus in %. */
type Levels = {temperature: number, oxygen: number, oceans: number, venus: number};

/* A player's visible stock, as it is spent during a plan. */
type Wallet = {
  megacredits: number;
  heat: number;
  plants: number;
  steel: number;
  titanium: number;
  steelValue: number;
  titaniumValue: number;
  /* True when heat pays like M€ (Helion). */
  heatIsMoney: boolean;
};

/* A purchase that raises global parameters or adds points: a standard project or a card in hand. */
type Purchase = {
  name: string;
  cost: number;
  /* M€ handed back after paying (Standard Technology, CrediCor). */
  rebate: number;
  steel: boolean;
  titanium: boolean;
  temperature: number;
  oxygen: number;
  oceans: number;
  venus: number;
  tr: number;
  /* VP printed on the card. */
  vp: number;
  greenery: boolean;
  city: boolean;
  /* True for a card, which can only be bought once. */
  card: boolean;
};

/* The global parameter tracks of one game: their limits and the bonuses printed on them. */
class Tracks {
  public readonly max: Readonly<GlobalParameterMaximums>;
  private readonly bonuses: GlobalParameterTracks;
  /* True when Venus must be completed for the game to end. */
  public readonly venusCounts: boolean;
  /* True when the Venus track is in the game at all. */
  public readonly venusInPlay: boolean;
  /* Most steps the bonuses printed on the tracks can add over a whole game. */
  public readonly mostBonusSteps: number;

  constructor(view: PlayerViewModel) {
    const options = view.game.gameOptions;
    this.max = getGlobalParameterMaximums(options.boardName);
    this.bonuses = getGlobalParameterTracks(options.boardName);
    this.venusInPlay = options.expansions.venus === true;
    this.venusCounts = this.venusInPlay && options.requiresVenusTrackCompletion === true;
    const {temperature, oxygen, venus} = this.bonuses;
    this.mostBonusSteps = [...temperature, ...oxygen, ...venus].filter((b) => b.bonus === 'ocean' || b.bonus === 'temperature').length;
  }

  public temperatureLeft(l: Levels): number {
    return Math.max(0, (this.max.temperature - l.temperature) / 2);
  }

  public oxygenLeft(l: Levels): number {
    return Math.max(0, this.max.oxygen - l.oxygen);
  }

  public oceansLeft(l: Levels): number {
    return Math.max(0, this.max.oceans - l.oceans);
  }

  public venusLeft(l: Levels): number {
    return this.venusInPlay ? Math.max(0, (this.max.venus - l.venus) / 2) : 0;
  }

  /* Steps still needed before the game can end. */
  public stepsLeft(l: Levels): number {
    return this.temperatureLeft(l) + this.oxygenLeft(l) + this.oceansLeft(l) + (this.venusCounts ? this.venusLeft(l) : 0);
  }

  /* Raises temperature by `n` steps in place. Returns the TR earned, track bonuses included. */
  public raiseTemperature(l: Levels, n: number): number {
    let tr = 0;
    for (let i = 0; i < n && l.temperature < this.max.temperature; i++) {
      const from = l.temperature;
      l.temperature += 2;
      tr++;
      for (const b of this.bonuses.temperature) {
        if (from < b.value && l.temperature >= b.value) {
          if (b.bonus === 'ocean') {
            tr += this.placeOceans(l, 1);
          } else if (b.bonus === 'tr') {
            tr++;
          }
        }
      }
    }
    return tr;
  }

  /* Raises oxygen by `n` steps in place. Returns the TR earned, track bonuses included. */
  public raiseOxygen(l: Levels, n: number): number {
    let tr = 0;
    for (let i = 0; i < n && l.oxygen < this.max.oxygen; i++) {
      const from = l.oxygen;
      l.oxygen++;
      tr++;
      for (const b of this.bonuses.oxygen) {
        if (from < b.value && l.oxygen >= b.value) {
          if (b.bonus === 'temperature') {
            tr += this.raiseTemperature(l, 1);
          } else if (b.bonus === 'tr') {
            tr++;
          }
        }
      }
    }
    return tr;
  }

  /* Places `n` oceans in place. Returns the TR earned. */
  public placeOceans(l: Levels, n: number): number {
    const placed = Math.min(n, this.oceansLeft(l));
    l.oceans += placed;
    return placed;
  }

  /* Raises Venus by `n` steps in place. Returns the TR earned, track bonuses included. */
  public raiseVenus(l: Levels, n: number): number {
    let tr = 0;
    for (let i = 0; i < n && this.venusInPlay && l.venus < this.max.venus; i++) {
      const from = l.venus;
      l.venus += 2;
      tr++;
      for (const b of this.bonuses.venus) {
        if (from < b.value && l.venus >= b.value && b.bonus === 'tr') {
          tr++;
        }
      }
    }
    return tr;
  }

  /* Applies a purchase's global effects in place. Returns the TR earned. */
  public apply(l: Levels, p: Purchase): number {
    let tr = 0;
    tr += this.raiseTemperature(l, p.temperature);
    tr += this.raiseOxygen(l, p.oxygen);
    tr += this.placeOceans(l, p.oceans);
    tr += this.raiseVenus(l, p.venus);
    return tr;
  }

  /* Steps a purchase completes toward the end of the game, from levels `l`. */
  public stepsFrom(l: Levels, p: Purchase): number {
    const after = {...l};
    this.apply(after, p);
    return this.stepsLeft(l) - this.stepsLeft(after);
  }
}

/* M€ that finishing the tracks costs at standard project prices, by where they stand. There are a few thousand cases. */
const standardPrices = new Map<string, number>();

/* The plain text of an input title. */
function titleText(title: string | Message): string {
  return typeof title === 'string' ? title : title.message;
}

function standardProject(name: string, cost: number, effect: Partial<Purchase>): Purchase {
  return {
    name, cost, rebate: 0, steel: false, titanium: false,
    temperature: 0, oxygen: 0, oceans: 0, venus: 0, tr: 0, vp: 0, greenery: false, city: false, card: false,
    ...effect,
  };
}

/* Something a player can buy in the last generation, scored by the points it adds. */
type Opportunity = {
  /* M€ it finally costs, after alloys and rebates. 0 for free conversions. */
  cost: number;
  /* M€ the player must hold to buy it, when that is more than `cost` (rebates come after paying). */
  need?: number;
  points: number;
  /* Spends the resources and updates the plan. */
  take: () => void;
};

/*
 * The end-game model: the score as it really stands, how soon the game can end, and whether the bot should end it.
 *
 * Built from one seat's `PlayerViewModel` only: that seat's hand plus public information. Stateless; every
 * question is answered from the view it was built with.
 */
export class EndGame {
  public readonly me: PublicPlayerModel;
  public readonly players: ReadonlyArray<PublicPlayerModel>;
  private readonly board: BoardView;
  private readonly tracks: Tracks;
  private readonly levels: Readonly<Levels>;
  private readonly scoreCache = new Map<Color, ScoreEstimate>();
  private readonly finishCache = new Map<Color, FinishEstimate>();
  private handCache: ReadonlyArray<Purchase> | undefined;
  private adviceCache: CloseAdvice | undefined;
  private readonly closingCache = new Map<Color, Closing>();
  private readonly greenerySiteCache = new Map<Color, ReadonlyArray<number>>();
  private citySiteCache: ReadonlyArray<number> | undefined;

  constructor(public readonly view: PlayerViewModel, public readonly params: EndGameParams = DEFAULT_END_GAME_PARAMS) {
    this.me = view.thisPlayer;
    this.players = view.players;
    this.board = BoardView.of(view.game.spaces);
    this.tracks = new Tracks(view);
    const game = view.game;
    this.levels = {temperature: game.temperature, oxygen: game.oxygenLevel, oceans: game.oceans, venus: game.venusScaleLevel};
  }

  private player(color: Color): PublicPlayerModel {
    return this.players.find((p) => p.color === color) ?? this.me;
  }

  private opponents(color: Color): ReadonlyArray<PublicPlayerModel> {
    return this.players.filter((p) => p.color !== color);
  }

  /* Global steps still needed before the game can end. */
  public stepsLeft(): number {
    return this.tracks.stepsLeft(this.levels);
  }

  /* Steps toward the end of the game that this raise completes from the tracks as they stand, track bonuses included. */
  public stepsFrom(raise: Raise): number {
    return this.tracks.stepsFrom(this.levels, standardProject('raise', 0, raise));
  }

  /* TR that this raise earns from the tracks as they stand, track bonuses included. */
  public trFrom(raise: Raise): number {
    return this.tracks.apply({...this.levels}, standardProject('raise', 0, raise));
  }

  // ---------- 1. Score now ----------

  /* Score of the player with `color` as the game stands now; equals what the server would report for a 2-player game without Turmoil. */
  public score(color: Color = this.me.color): ScoreEstimate {
    const cached = this.scoreCache.get(color);
    if (cached !== undefined) {
      return cached;
    }
    const p = this.player(color);
    const game = this.view.game;
    const milestones = 5 * game.milestones.filter((m) => m.color === color).length;
    let awards = 0;
    for (const award of game.awards) {
      if (award.color !== undefined) {
        awards += this.awardPoints(award.scores, color);
      }
    }
    let greenery = 0;
    let city = 0;
    for (const s of game.spaces) {
      if (s.tileType === undefined || !this.owns(s, color)) {
        continue;
      }
      if (GREENERY_TILES.has(s.tileType)) {
        greenery++;
      }
      if (CITY_TILES.has(s.tileType)) {
        city += this.board.adjacent(s.id).filter((a) => a.tileType !== undefined && GREENERY_TILES.has(a.tileType)).length;
      }
    }
    let cards = 0;
    for (const c of p.tableau) {
      cards += this.cardVictoryPoints(p, c);
    }
    const terraformRating = p.terraformRating;
    const result: ScoreEstimate = {
      color, terraformRating, milestones, awards, greenery, city, cards,
      total: terraformRating + milestones + awards + greenery + city + cards,
    };
    this.scoreCache.set(color, result);
    return result;
  }

  /* Scores of every player now, in seat order. */
  public scores(): ReadonlyArray<ScoreEstimate> {
    return this.players.map((p) => this.score(p.color));
  }

  private owns(s: SpaceModel, color: Color): boolean {
    return s.color === color || s.coOwner === color;
  }

  /* VP `color` gets from one funded award with these scores (5 for first; 2 for second with 3+ players). */
  private awardPoints(scores: ReadonlyArray<{color: Color, score: number}>, color: Color): number {
    if (scores.length < 2) {
      return 0;
    }
    const sorted = [...scores].sort((a, b) => b.score - a.score);
    const mine = scores.find((s) => s.color === color)?.score;
    if (mine === undefined) {
      return 0;
    }
    const top = sorted[0].score;
    if (mine === top) {
      return 5;
    }
    if (sorted[1].score === top || sorted.length <= 2) {
      return 0;
    }
    const second = sorted.find((s) => s.score < top)?.score;
    return mine === second ? 2 : 0;
  }

  /* VP printed on one played card, counted the way the server counts it. */
  private cardVictoryPoints(p: PublicPlayerModel, c: CardModel): number {
    const info = cardInfo(c.name);
    const vp = info?.card.victoryPoints;
    if (info === undefined || vp === undefined) {
      return 0;
    }
    if (typeof vp === 'number') {
      return vp;
    }
    if (vp === 'special') {
      return this.specialVictoryPoints(c);
    }
    return this.countVictoryPoints(p, info, c, vp);
  }

  /* VP of the cards whose scoring is written in code. Only Search For Life is handled; the rest count 0. */
  private specialVictoryPoints(c: CardModel): number {
    switch (c.name) {
    case CardName.SEARCH_FOR_LIFE:
      return (c.resources ?? 0) > 0 ? 3 : 0;
    default:
      return 0;
    }
  }

  /* VP of a card whose points depend on resources, tags, cities, oceans or colonies, the way the server's `Counter` counts them. */
  private countVictoryPoints(p: PublicPlayerModel, info: CardInfo, c: CardModel, vp: CountableVictoryPoints): number {
    let n = 0;
    const spaces = vp.nextToThis !== undefined ? this.nextToTile(p, info) : this.view.game.spaces;
    if (vp.resourcesHere !== undefined) {
      n += c.resources ?? 0;
    }
    const tag = vp.tag;
    if (tag !== undefined) {
      n += vp.all === true ? this.players.reduce((acc, q) => acc + (q.tags[tag] ?? 0), 0) : p.tags[tag] ?? 0;
    }
    if (vp.cities !== undefined) {
      n += spaces.filter((s) => s.tileType !== undefined && CITY_TILES.has(s.tileType) && (vp.all !== false || s.color === p.color)).length;
    }
    if (vp.oceans !== undefined) {
      n += spaces.filter((s) => s.tileType !== undefined && OCEAN_TILES.has(s.tileType)).length;
    }
    if (vp.colonies !== undefined) {
      for (const colony of this.view.game.colonies) {
        n += vp.all === true ? colony.colonies.length : colony.colonies.filter((x) => x === p.color).length;
      }
    }
    if (vp.each !== undefined) {
      n *= vp.each;
    }
    if (vp.per !== undefined) {
      n = Math.floor(n / vp.per);
    }
    return n;
  }

  /* Spaces next to the tile the card placed for its owner. */
  private nextToTile(p: PublicPlayerModel, info: CardInfo): ReadonlyArray<SpaceModel> {
    const types: ReadonlyArray<TileType> = info.card.tilesBuilt;
    const tile = this.view.game.spaces.find((s) => s.tileType !== undefined && types.includes(s.tileType) && s.color === p.color);
    return tile === undefined ? [] : this.board.adjacent(tile.id);
  }

  // ---------- 2. Finishing the tracks ----------

  /* What `p` visibly holds, ready to be spent by a plan. */
  private wallet(p: PublicPlayerModel): Wallet {
    return {
      megacredits: p.megacredits,
      heat: p.heat,
      plants: p.plants,
      steel: p.steel,
      titanium: p.titanium,
      steelValue: p.steelValue,
      titaniumValue: p.titaniumValue,
      heatIsMoney: this.has(p, CardName.HELION),
    };
  }

  /* True when `p` has played the card. */
  private has(p: PublicPlayerModel, name: CardName): boolean {
    return p.tableau.some((c) => c.name === name);
  }

  /* Plants one greenery costs this player. */
  public plantsPerGreenery(color: Color = this.me.color): number {
    let n = 8;
    for (const c of this.player(color).tableau) {
      n -= cardInfo(c.name)?.behavior?.greeneryDiscount ?? 0;
    }
    return n;
  }

  /* True when the player has passed for the rest of this generation. */
  private passed(color: Color): boolean {
    return this.view.game.passedPlayers.includes(color);
  }

  /* The standard projects `p` can buy, at its price. */
  private standardProjects(p: PublicPlayerModel): Array<Purchase> {
    const rebate = (cost: number) => (this.has(p, CardName.STANDARD_TECHNOLOGY) ? 3 : 0) + (this.has(p, CardName.CREDICOR) && cost >= 20 ? 4 : 0);
    const list = [
      standardProject('asteroid', ASTEROID, {temperature: 1, rebate: rebate(ASTEROID)}),
      standardProject('aquifer', AQUIFER, {oceans: 1, rebate: rebate(AQUIFER)}),
      standardProject('greenery', GREENERY, {oxygen: 1, greenery: true, rebate: rebate(GREENERY)}),
      standardProject('city', CITY, {city: true, rebate: rebate(CITY)}),
    ];
    if (this.tracks.venusInPlay) {
      list.push(standardProject('air scrapping', AIR_SCRAPPING, {venus: 1, rebate: rebate(AIR_SCRAPPING)}));
    }
    return list;
  }

  /* Cards in my hand I can play now that raise a parameter or carry printed VP. */
  private hand(): ReadonlyArray<Purchase> {
    if (this.handCache !== undefined) {
      return this.handCache;
    }
    const menu = this.playableFromMenu(this.view.waitingFor);
    const list: Array<Purchase> = [];
    for (const c of this.view.cardsInHand) {
      if (menu !== undefined ? !menu.has(c.name) : !this.requirementsMet(c.name)) {
        continue;
      }
      const info = cardInfo(c.name);
      if (info === undefined) {
        continue;
      }
      const purchase = this.cardPurchase(info, c.calculatedCost ?? info.cost);
      if (purchase !== undefined) {
        list.push(purchase);
      }
    }
    this.handCache = list;
    return list;
  }

  /* Names of the project cards the action menu offers, or undefined when the bot isn't at its action menu. */
  private playableFromMenu(input: PlayerInputModel | undefined): Set<CardName> | undefined {
    if (input?.type !== 'or' || !/^Take your (first|next) action$/.test(titleText(input.title))) {
      return undefined;
    }
    for (const opt of input.options) {
      if (opt.type === 'projectCard') {
        if (!/standard project/i.test(titleText(opt.title))) {
          return new Set(opt.cards.filter((c) => c.isDisabled !== true).map((c) => c.name));
        }
      }
    }
    return new Set();
  }

  /* True when the card's global and tag requirements are met right now. Unknown requirements count as unmet. */
  private requirementsMet(name: CardName): boolean {
    const info = cardInfo(name);
    if (info === undefined) {
      return false;
    }
    const l = this.levels;
    for (const r of info.card.requirements) {
      const max = r.max === true;
      const check = (have: number, need: number) => (max ? have <= need : have >= need);
      if (r.temperature !== undefined) {
        if (!check(l.temperature, r.temperature)) {
          return false;
        }
      } else if (r.oxygen !== undefined) {
        if (!check(l.oxygen, r.oxygen)) {
          return false;
        }
      } else if (r.oceans !== undefined) {
        if (!check(l.oceans, r.oceans)) {
          return false;
        }
      } else if (r.venus !== undefined) {
        if (!check(l.venus, r.venus)) {
          return false;
        }
      } else if (r.tag !== undefined) {
        const tags = this.me.tags;
        const have = (tags[r.tag] ?? 0) + (r.tag === Tag.WILD ? 0 : tags[Tag.WILD] ?? 0);
        if (!check(have, r.count ?? 1)) {
          return false;
        }
      } else if (r.tr !== undefined) {
        if (!check(this.me.terraformRating, r.tr)) {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  /* A card as a purchase, when it moves a parameter or carries VP; undefined otherwise. */
  private cardPurchase(info: CardInfo, cost: number): Purchase | undefined {
    const b = info.behavior;
    const vp = this.victoryPointsOnPlay(info);
    const g = b?.global;
    const purchase: Purchase = {
      name: info.name,
      cost,
      rebate: this.has(this.me, CardName.CREDICOR) && info.cost >= 20 ? 4 : 0,
      steel: info.tags.includes(Tag.BUILDING),
      titanium: info.tags.includes(Tag.SPACE),
      temperature: Math.max(0, g?.temperature ?? 0),
      oxygen: Math.max(0, g?.oxygen ?? 0) + (b?.greenery !== undefined ? 1 : 0),
      oceans: b?.ocean !== undefined ? b.ocean.count ?? 1 : 0,
      venus: Math.max(0, g?.venus ?? 0),
      tr: typeof b?.tr === 'number' ? b.tr : 0,
      vp,
      greenery: b?.greenery !== undefined,
      city: b?.city !== undefined,
      card: true,
    };
    const useful = purchase.temperature + purchase.oxygen + purchase.oceans + purchase.venus + purchase.tr + purchase.vp > 0;
    return useful && info.type !== CardType.PRELUDE ? purchase : undefined;
  }

  /* VP a card in my hand will be worth once played now: printed, per tag, per city, or its starting resources. */
  private victoryPointsOnPlay(info: CardInfo): number {
    const vp = info.card.victoryPoints;
    if (vp === undefined || vp === 'special') {
      return 0;
    }
    if (typeof vp === 'number') {
      return vp;
    }
    let n = 0;
    if (vp.resourcesHere !== undefined && typeof info.behavior?.addResources === 'number') {
      n += info.behavior.addResources;
    }
    if (vp.tag !== undefined && vp.all !== true) {
      n += (this.me.tags[vp.tag] ?? 0) + (info.type === CardType.EVENT ? 0 : info.tags.filter((t) => t === vp.tag).length);
    }
    if (vp.cities !== undefined && vp.nextToThis === undefined) {
      n += this.view.game.spaces.filter((s) => s.tileType !== undefined && CITY_TILES.has(s.tileType)).length;
    }
    return Math.floor(n * (vp.each ?? 1) / (vp.per ?? 1));
  }

  /*
   * Pays for `p` from `w` in place, alloys first. Returns the M€ (and M€-like heat) it took, or undefined when
   * the wallet can't cover it.
   */
  private pay(w: Wallet, p: Purchase): number | undefined {
    let due = p.cost;
    let steel = 0;
    let titanium = 0;
    if (p.titanium && w.titanium > 0) {
      titanium = Math.min(w.titanium, Math.floor(due / w.titaniumValue));
      due -= titanium * w.titaniumValue;
    }
    if (p.steel && w.steel > 0) {
      steel = Math.min(w.steel, Math.floor(due / w.steelValue));
      due -= steel * w.steelValue;
    }
    const heat = w.heatIsMoney ? w.heat : 0;
    if (w.megacredits + heat < due) {
      return undefined;
    }
    w.titanium -= titanium;
    w.steel -= steel;
    const fromMoney = Math.min(w.megacredits, due);
    w.megacredits -= fromMoney;
    w.heat -= due - fromMoney;
    w.megacredits += p.rebate;
    return due - p.rebate;
  }

  /* Uses heat, at most `heatSteps` times, and plants on the tracks, in place. Returns the steps they complete. */
  private freeSteps(w: Wallet, l: Levels, ppg: number, heatSteps = Infinity): number {
    const before = this.tracks.stepsLeft(l);
    for (let i = 0; i < heatSteps && w.heat >= HEAT_FOR_TEMPERATURE && this.tracks.temperatureLeft(l) > 0; i++) {
      w.heat -= HEAT_FOR_TEMPERATURE;
      this.tracks.raiseTemperature(l, 1);
    }
    while (w.plants >= ppg && this.tracks.oxygenLeft(l) > 0) {
      w.plants -= ppg;
      this.tracks.raiseOxygen(l, 1);
    }
    return before - this.tracks.stepsLeft(l);
  }

  /*
   * Buys steps cheapest-first in place until the tracks are done or the money runs out. With `unlimited`, money
   * is no object. Returns the steps bought and what they cost.
   */
  private buySteps(w: Wallet, l: Levels, options: ReadonlyArray<Purchase>, unlimited: boolean): {steps: number, spent: number, bought: Array<Purchase>} {
    const used = new Set<Purchase>();
    const bought: Array<Purchase> = [];
    let steps = 0;
    let spent = 0;
    for (;;) {
      if (this.tracks.stepsLeft(l) === 0) {
        break;
      }
      let best: Purchase | undefined;
      let bestPrice = Infinity;
      for (const o of options) {
        if (used.has(o)) {
          continue;
        }
        const gain = this.tracks.stepsFrom(l, o);
        if (gain <= 0) {
          continue;
        }
        const price = this.netCost(w, o) / gain;
        if (price < bestPrice) {
          best = o;
          bestPrice = price;
        }
      }
      if (best === undefined) {
        break;
      }
      const gain = this.tracks.stepsFrom(l, best);
      let paid: number | undefined;
      if (unlimited) {
        paid = this.netCost(w, best);
        const trial = {...w, megacredits: Infinity};
        this.pay(trial, best);
        w.steel = trial.steel;
        w.titanium = trial.titanium;
      } else {
        paid = this.pay(w, best);
      }
      if (paid === undefined) {
        break;
      }
      this.tracks.apply(l, best);
      if (best.card) {
        used.add(best);
      }
      bought.push(best);
      steps += gain;
      spent += paid;
    }
    return {steps, spent, bought};
  }

  /* M€ a purchase would take from this wallet once alloys and rebates are counted. */
  private netCost(w: Wallet, p: Purchase): number {
    let due = p.cost;
    if (p.titanium) {
      due -= Math.min(w.titanium, Math.floor(due / w.titaniumValue)) * w.titaniumValue;
    }
    if (p.steel) {
      due -= Math.min(w.steel, Math.floor(due / w.steelValue)) * w.steelValue;
    }
    return Math.max(0, due - p.rebate);
  }

  private stepOptions(p: PublicPlayerModel): Array<Purchase> {
    const list = this.standardProjects(p).filter((o) => !o.city);
    if (p.color === this.me.color) {
      list.push(...this.hand());
    }
    return list;
  }

  /*
   * What the player with `color` can do to the tracks this generation from what it visibly holds: heat, plants,
   * M€ for standard projects (cheapest per step first, track bonuses included) and, for my own seat, playable cards
   * in hand. A player that has passed can do nothing.
   */
  public finish(color: Color = this.me.color): FinishEstimate {
    const cached = this.finishCache.get(color);
    if (cached !== undefined) {
      return cached;
    }
    const p = this.player(color);
    const left = this.stepsLeft();
    let result: FinishEstimate;
    if (this.passed(color)) {
      result = {steps: 0, spent: 0, finishCost: left === 0 ? 0 : Infinity, canFinish: left === 0};
    } else {
      const options = this.stepOptions(p);
      const ppg = this.plantsPerGreenery(color);
      const w = this.wallet(p);
      const l = {...this.levels};
      let steps = this.freeSteps(w, l, ppg);
      const unlimitedWallet = {...w};
      const unlimitedLevels = {...l};
      const bought = this.buySteps(w, l, options, false);
      steps += bought.steps;
      const all = this.buySteps(unlimitedWallet, unlimitedLevels, options, true);
      const finishCost = this.tracks.stepsLeft(unlimitedLevels) === 0 ? all.spent : Infinity;
      result = {steps, spent: bought.spent, finishCost, canFinish: steps >= left};
    }
    this.finishCache.set(color, result);
    return result;
  }

  /*
   * True when I could still finish every track this generation, from what I hold, after a move that raises the
   * tracks by `raise` and costs `megacredits` M€ (heat makes up any M€ I lack, as only Helion can pay that way).
   * Heat I'd rather keep (see `closingHeatSteps`) doesn't count.
   */
  public canFinishAfter(raise: Raise, megacredits: number): boolean {
    const l = {...this.levels};
    this.tracks.apply(l, standardProject('raise', 0, raise));
    if (this.tracks.stepsLeft(l) === 0) {
      return true;
    }
    if (this.passed(this.me.color)) {
      return false;
    }
    const w = this.wallet(this.me);
    w.megacredits -= megacredits;
    if (w.megacredits < 0) {
      w.heat += w.megacredits;
      w.megacredits = 0;
    }
    if (w.heat < 0) {
      return false;
    }
    this.freeSteps(w, l, this.plantsPerGreenery(this.me.color), this.closingHeatSteps());
    this.buySteps(w, l, this.stepOptions(this.me), false);
    return this.tracks.stepsLeft(l) === 0;
  }

  // ---------- 3. Can the game end this generation? ----------

  /* True when the player with `color` can complete every global parameter this generation by itself. */
  public canEndAlone(color: Color = this.me.color): boolean {
    return this.stepsLeft() <= this.mostSteps(color) && this.finish(color).canFinish;
  }

  /*
   * A number of steps the player with `color` surely can't beat this generation, from what it visibly holds.
   *
   * Generous but quick: most of the game the tracks are far out of anyone's reach, and this settles it.
   */
  private mostSteps(color: Color): number {
    if (this.passed(color)) {
      return 0;
    }
    const p = this.player(color);
    const w = this.wallet(p);
    const free = w.heat / HEAT_FOR_TEMPERATURE + w.plants / this.plantsPerGreenery(color);
    const money = (w.megacredits + (w.heatIsMoney ? w.heat : 0)) / LEAST_STEP_PRICE;
    let steps = free + money + this.tracks.mostBonusSteps;
    if (color === this.me.color) {
      for (const c of this.hand()) {
        steps += c.temperature + c.oxygen + c.oceans + c.venus;
      }
    }
    return steps;
  }

  /*
   * True when the players together can complete every global parameter this generation from what they visibly
   * hold (opponents' hidden hands are not counted).
   */
  public canEndTogether(): boolean {
    return this.tableSteps() >= this.stepsLeft();
  }

  /* Steps the whole table can complete this generation from visible holdings, one player after another. */
  public tableSteps(): number {
    return this.tablePlan().steps;
  }

  /* What the whole table can do to the tracks this generation from what it visibly holds. */
  public tablePlan(): TablePlan {
    const l = {...this.levels};
    const before = this.tracks.stepsLeft(l);
    const active = this.players.filter((p) => !this.passed(p.color));
    const wallets = active.map((p) => this.wallet(p));
    const {free, finishCost, money} = this.tableMeans(active, wallets, l);
    active.forEach((p, i) => this.buySteps(wallets[i], l, this.stepOptions(p), false));
    return {free, steps: before - this.tracks.stepsLeft(l), finishCost, money};
  }

  /* `tablePlan` without `steps`. Uses the heat and plants of the `active` players up, in `wallets` and `l`. */
  private tableMeans(active: ReadonlyArray<PublicPlayerModel>, wallets: ReadonlyArray<Wallet>, l: Levels): Omit<TablePlan, 'steps'> {
    const before = this.tracks.stepsLeft(l);
    active.forEach((p, i) => this.freeSteps(wallets[i], l, this.plantsPerGreenery(p.color)));
    const free = before - this.tracks.stepsLeft(l);
    const money = wallets.reduce((acc, w) => acc + w.megacredits + (w.heatIsMoney ? w.heat : 0), 0);
    return {free, finishCost: this.standardPrice(l), money};
  }

  /* M€ that finishing the tracks from `l` costs with standard projects alone, at full price. */
  private standardPrice(l: Levels): number {
    const key = `${this.view.game.gameOptions.boardName} ${this.tracks.venusInPlay} ${this.tracks.venusCounts} ${l.temperature} ${l.oxygen} ${l.oceans} ${l.venus}`;
    let price = standardPrices.get(key);
    if (price === undefined) {
      const sps = this.standardProjects(this.me).filter((o) => !o.city).map((o) => ({...o, rebate: 0}));
      price = this.buySteps({...this.wallet(this.me), megacredits: Infinity, steel: 0, titanium: 0, heat: 0}, {...l}, sps, true).spent;
      standardPrices.set(key, price);
    }
    return price;
  }

  // ---------- 4. Last-generation gain ----------

  /*
   * Points the player with `color` can still add this generation by spending everything sensibly, with the tracks
   * as they stand: heat and plants, a claimable milestone, a winning award, standard projects, unused VP actions,
   * playable VP cards (my seat) or an allowance for the hidden hand (opponents), and the plants converted after the
   * final production. Greedy, best points per M€ first.
   */
  public lastGenerationGain(color: Color = this.me.color): number {
    return this.spendAll(color, {...this.levels}, true).points;
  }

  /*
   * Greedy last-generation plan for `color` from levels `l` (updated in place). With `takeSteps` false the player
   * earns nothing from the tracks (someone else is finishing them). With `finishFirst` the player first completes
   * every track it can, cheapest steps first, and only then spends the rest. It turns heat into temperature at most
   * `heatSteps` times. `heat` is all the heat it spends.
   */
  private spendAll(color: Color, l: Levels, takeSteps: boolean, finishFirst = false, heatSteps = Infinity): {points: number, spent: number, heat: number} {
    const p = this.player(color);
    const ppg = this.plantsPerGreenery(color);
    const w = this.wallet(p);
    let points = 0;
    let spent = 0;
    const greenerySites = this.greenerySites(color);
    const citySites = this.citySites();
    let nextGreenery = 0;
    let nextCity = 0;
    const greeneryLeft = () => nextGreenery < greenerySites.length;
    const greeneryValue = () => (greeneryLeft() ? 1 + greenerySites[nextGreenery] : 0);
    const placeGreenery = () => {
      points += greeneryValue();
      nextGreenery++;
    };
    const canAct = !this.passed(color);

    if (canAct) {
      const game = this.view.game;
      let milestonesLeft = MAX_MILESTONES - game.milestones.filter((m) => m.color !== undefined).length;
      const claimable = game.milestones.filter((m) => m.color === undefined && m.scores.some((s) => s.color === color && s.claimable));
      let funded = game.awards.filter((a) => a.color !== undefined).length;
      const winnable = game.awards.filter((a) => a.color === undefined && this.leads(a.scores, color));
      const usedCards = new Set<Purchase>();
      let hiddenVp = color === this.me.color ? 0 : p.cardsInHandNbr * this.params.hiddenCardVp;
      const sps = this.standardProjects(p);
      const cards = color === this.me.color ? this.hand() : [];

      if (finishFirst) {
        const before = this.tracks.stepsLeft(l);
        while (heatSteps > 0 && w.heat >= HEAT_FOR_TEMPERATURE && this.tracks.temperatureLeft(l) > 0) {
          w.heat -= HEAT_FOR_TEMPERATURE;
          heatSteps--;
          this.tracks.raiseTemperature(l, 1);
        }
        while (w.plants >= ppg && this.tracks.oxygenLeft(l) > 0) {
          w.plants -= ppg;
          this.tracks.raiseOxygen(l, 1);
          placeGreenery();
        }
        const finishing = this.buySteps(w, l, this.stepOptions(p), false);
        spent += finishing.spent;
        points += before - this.tracks.stepsLeft(l);
        for (const b of finishing.bought) {
          points += b.vp + b.tr;
          if (b.greenery) {
            placeGreenery();
          }
          if (b.card) {
            usedCards.add(b);
          }
        }
      }

      for (;;) {
        const options: Array<Opportunity> = [];
        if (takeSteps && heatSteps > 0 && w.heat >= HEAT_FOR_TEMPERATURE && this.tracks.temperatureLeft(l) > 0) {
          options.push({cost: 0, points: this.tracks.stepsFrom(l, standardProject('heat', 0, {temperature: 1})), take: () => {
            w.heat -= HEAT_FOR_TEMPERATURE;
            heatSteps--;
            points += this.tracks.raiseTemperature(l, 1);
          }});
        }
        if (w.plants >= ppg && greeneryLeft()) {
          options.push({cost: 0, points: greeneryValue() + (takeSteps ? this.tracks.stepsFrom(l, standardProject('g', 0, {oxygen: 1})) : 0), take: () => {
            w.plants -= ppg;
            placeGreenery();
            if (takeSteps) {
              points += this.tracks.raiseOxygen(l, 1);
            }
          }});
        }
        if (milestonesLeft > 0 && claimable.length > 0) {
          options.push({cost: MILESTONE_COST, points: 5, take: () => {
            this.payFlat(w, MILESTONE_COST);
            spent += MILESTONE_COST;
            points += 5;
            claimable.pop();
            milestonesLeft--;
          }});
        }
        if (funded < MAX_AWARDS && winnable.length > 0) {
          const cost = AWARD_COSTS[funded];
          options.push({cost, points: 5, take: () => {
            this.payFlat(w, cost);
            spent += cost;
            points += 5;
            winnable.pop();
            funded++;
          }});
        }
        for (const sp of sps) {
          if ((sp.greenery && !greeneryLeft()) || (sp.city && nextCity >= citySites.length)) {
            continue;
          }
          const gain = this.purchasePoints(sp, l, takeSteps, () => greeneryValue(), () => citySites[nextCity] ?? 0);
          if (gain > 0) {
            options.push({cost: this.netCost(w, sp), need: this.netCost(w, sp) + sp.rebate, points: gain, take: () => this.buy(w, sp, l, takeSteps, (paid) => {
              spent += paid;
              points += gain;
              if (sp.greenery) {
                nextGreenery++;
              }
              if (sp.city) {
                nextCity++;
              }
            })});
          }
        }
        for (const c of cards) {
          if (usedCards.has(c)) {
            continue;
          }
          const gain = this.purchasePoints(c, l, takeSteps, () => greeneryValue(), () => 0);
          if (gain > 0) {
            options.push({cost: this.netCost(w, c), need: this.netCost(w, c) + c.rebate, points: gain, take: () => this.buy(w, c, l, takeSteps, (paid) => {
              spent += paid;
              points += gain;
              usedCards.add(c);
              if (c.greenery) {
                nextGreenery++;
              }
            })});
          }
        }
        if (hiddenVp > 0) {
          const money = w.megacredits + (w.heatIsMoney ? w.heat : 0);
          const vp = Math.min(hiddenVp, money / this.params.hiddenCardPrice);
          if (vp > 0.05) {
            options.push({cost: vp * this.params.hiddenCardPrice, points: vp, take: () => {
              this.payFlat(w, vp * this.params.hiddenCardPrice);
              spent += vp * this.params.hiddenCardPrice;
              points += vp;
              hiddenVp -= vp;
            }});
          }
        }
        const money = w.megacredits + (w.heatIsMoney ? w.heat : 0);
        let best: Opportunity | undefined;
        let bestRatio = -Infinity;
        for (const o of options) {
          if ((o.need ?? o.cost) > money + 1e-9) {
            continue;
          }
          const ratio = o.cost === 0 ? Infinity : o.points / o.cost;
          if (ratio > bestRatio) {
            best = o;
            bestRatio = ratio;
          }
        }
        if (best === undefined) {
          break;
        }
        const progress = points + spent;
        best.take();
        if (points + spent === progress) {
          break;
        }
      }
      points += this.unusedActionPoints(p);
    }
    // Plants left after the final production become greeneries once the game is over.
    const finalPlants = w.plants + p.plantProduction;
    for (let i = Math.floor(finalPlants / ppg); i > 0 && greeneryLeft(); i--) {
      placeGreenery();
    }
    return {points, spent, heat: p.heat - w.heat};
  }

  private payFlat(w: Wallet, cost: number): void {
    const fromMoney = Math.min(w.megacredits, cost);
    w.megacredits -= fromMoney;
    w.heat -= cost - fromMoney;
  }

  private buy(w: Wallet, p: Purchase, l: Levels, takeSteps: boolean, after: (paid: number) => void): void {
    const paid = this.pay(w, p);
    if (paid === undefined) {
      return;
    }
    if (takeSteps) {
      this.tracks.apply(l, p);
    }
    after(paid);
  }

  /* Points a purchase adds in the last generation. */
  private purchasePoints(p: Purchase, l: Levels, takeSteps: boolean, greenery: () => number, city: () => number): number {
    let points = p.vp + p.tr;
    if (takeSteps) {
      points += this.tracks.stepsFrom(l, p);
    }
    if (p.greenery) {
      points += greenery();
    }
    if (p.city) {
      points += city();
    }
    return points;
  }

  /* True when `color` alone has the best score for this award. */
  private leads(scores: ReadonlyArray<{color: Color, score: number}>, color: Color): boolean {
    const mine = scores.find((s) => s.color === color)?.score;
    return mine !== undefined && scores.every((s) => s.color === color || s.score < mine);
  }

  /*
   * For each empty land space, best first: the VP a greenery there adds through `color`'s adjacent cities. The rule
   * that greeneries go next to the owner's tiles is ignored; the best sites are next to its cities anyway.
   */
  private greenerySites(color: Color): ReadonlyArray<number> {
    const cached = this.greenerySiteCache.get(color);
    if (cached !== undefined) {
      return cached;
    }
    const sites = this.view.game.spaces
      .filter((s) => this.board.isOpenLand(s))
      .map((s) => this.board.adjacent(s.id).filter((a) => a.tileType !== undefined && CITY_TILES.has(a.tileType) && a.color === color).length)
      .sort((a, b) => b - a);
    this.greenerySiteCache.set(color, sites);
    return sites;
  }

  /* For each legal city space, best first: the greeneries already next to it. */
  private citySites(): ReadonlyArray<number> {
    if (this.citySiteCache !== undefined) {
      return this.citySiteCache;
    }
    this.citySiteCache = this.view.game.spaces
      .filter((s) => this.board.isOpenLand(s))
      .filter((s) => !this.board.adjacent(s.id).some((a) => a.tileType !== undefined && CITY_TILES.has(a.tileType)))
      .map((s) => this.board.adjacent(s.id).filter((a) => a.tileType !== undefined && GREENERY_TILES.has(a.tileType)).length)
      .sort((a, b) => b - a);
    return this.citySiteCache;
  }

  /* VP from blue-card actions that add VP resources to their own card and haven't been used this generation. */
  private unusedActionPoints(p: PublicPlayerModel): number {
    let points = 0;
    for (const c of p.tableau) {
      const per = this.resourceVp(c.name);
      if (per === undefined || p.actionsThisGeneration.includes(c.name)) {
        continue;
      }
      const r = c.resources ?? 0;
      points += per.each * (Math.floor((r + per.add) / per.per) - Math.floor(r / per.per));
    }
    return points;
  }

  /* How a card's free action feeds its own VP: resources added per use, and VP `each` per `per` resources. */
  private resourceVp(name: CardName): {add: number, each: number, per: number} | undefined {
    const info = cardInfo(name);
    const vp = info?.card.victoryPoints;
    const action = info?.actionBehavior;
    if (info === undefined || action === undefined || typeof vp !== 'object' || vp.resourcesHere === undefined) {
      return undefined;
    }
    if (action.spend !== undefined || typeof action.addResources !== 'number') {
      return undefined;
    }
    return {add: action.addResources, each: vp.each ?? 1, per: vp.per ?? 1};
  }

  // ---------- 5. Engine ----------

  /*
   * VP the player with `color` is expected to add per extra generation if the game goes on: income turned into
   * points at `vpPrice`, plant production as greeneries, heat production as temperature (worth an asteroid's M€),
   * and the free actions that add VP resources.
   */
  public engine(color: Color = this.me.color): number {
    const p = this.player(color);
    const price = this.params.vpPrice;
    let points = Math.max(0, this.income(p)) / price;
    points += Math.max(0, p.plantProduction) / this.plantsPerGreenery(color) * 1.5;
    if (this.tracks.temperatureLeft(this.levels) > 0) {
      points += (p.heatProduction + p.energyProduction) / HEAT_FOR_TEMPERATURE * ASTEROID / price;
    }
    for (const c of p.tableau) {
      const per = this.resourceVp(c.name);
      if (per !== undefined) {
        points += per.add * per.each / per.per;
      }
    }
    return points;
  }

  // ---------- 6. The clock ----------

  /*
   * Generations still to be played after this one; 0 means this is the last generation.
   *
   * A forecast of the table, built from mechanics rather than history: this generation ends the game when the M€ the
   * table needs to finish (after its heat and plants) fits in `endSpend` of a generation's income plus `stockSpend`
   * of its savings. Until then each generation the table turns its heat and plant production and `paceSpend` of its
   * income (at `stepPrice` M€ a step) into steps, and every step adds 1 M€ to someone's income. It does not know
   * what I will decide: when `shouldClose()` is true, this is the last generation whatever this says.
   */
  public generationsLeft(): number {
    const left = this.stepsLeft();
    if (left === 0) {
      return 0;
    }
    const params = this.params;
    const active = this.players.filter((p) => !this.passed(p.color));
    const plan = this.tableMeans(active, active.map((p) => this.wallet(p)), {...this.levels});
    const activeIncome = active.reduce((acc, p) => acc + this.baseIncome(p), 0);
    if (plan.finishCost <= params.endSpend * Math.min(activeIncome, plan.money) + params.stockSpend * plan.money) {
      return 0;
    }
    let income = this.players.reduce((acc, p) => acc + this.baseIncome(p), 0);
    const production = this.players.reduce((acc, p) =>
      acc + Math.max(0, p.heatProduction + p.energyProduction) / HEAT_FOR_TEMPERATURE + Math.max(0, p.plantProduction) / this.plantsPerGreenery(p.color), 0);
    let steps = left - Math.min(left - 0.5, plan.free + params.paceSpend * income / params.stepPrice);
    income += left - steps;
    for (let k = 1; k < 50; k++) {
      const cost = Math.max(0, steps - production) * params.stepPrice;
      if (cost <= (params.endSpend + params.stockSpend) * income) {
        return k;
      }
      const made = production + params.paceSpend * income / params.stepPrice;
      steps -= made;
      income += made;
    }
    return 50;
  }

  /* M€ a player gets in the next production phase: TR plus M€ production. */
  private baseIncome(p: PublicPlayerModel): number {
    return p.terraformRating + p.megacreditProduction;
  }

  /* M€ a player gets in the next production phase, counting steel and titanium at 80% of their value. */
  private income(p: PublicPlayerModel): number {
    return this.baseIncome(p) + 0.8 * (p.steelProduction * p.steelValue + p.titaniumProduction * p.titaniumValue);
  }

  /* True when this generation is expected to be the last: I'm advised to close, or the table is expected to finish. */
  public isLastGeneration(): boolean {
    return this.shouldClose() || this.generationsLeft() === 0;
  }

  // ---------- 7. The decision ----------

  /*
   * Final margin of the player with `color` over the best other player if it finishes the tracks now: it takes every
   * remaining step, then everyone spends the rest sensibly (`lastGenerationGain` without the tracks for the others).
   * Opponents' hidden hands get an allowance; my own hand is known.
   */
  public closingMargin(color: Color = this.me.color): number {
    return this.closing(color).margin;
  }

  /*
   * Most times I should turn heat into temperature to finish the tracks.
   *
   * It's less than my heat allows when the rest is worth more as a lead in Thermalist.
   */
  public closingHeatSteps(): number {
    return this.closing(this.me.color).heatSteps;
  }

  /*
   * The best way for the player with `color` to finish the tracks now.
   *
   * It uses all the heat it can, unless paying for some of those steps leaves it better off in Thermalist.
   */
  private closing(color: Color): Closing {
    const cached = this.closingCache.get(color);
    if (cached !== undefined) {
      return cached;
    }
    const most = Math.min(Math.floor(this.player(color).heat / HEAT_FOR_TEMPERATURE), this.tracks.temperatureLeft(this.levels));
    let best = this.closingWith(color, most);
    if (this.thermalist() !== undefined) {
      for (let heatSteps = most - 1; heatSteps >= 0; heatSteps--) {
        const closing = this.closingWith(color, heatSteps);
        if (closing.finishes && closing.margin > best.margin) {
          best = closing;
        }
      }
    }
    this.closingCache.set(color, best);
    return best;
  }

  /* What comes of the player with `color` finishing the tracks now, turning heat into temperature at most `heatSteps` times. */
  private closingWith(color: Color, heatSteps: number): Closing & {finishes: boolean} {
    const l = {...this.levels};
    const closer = this.spendAll(color, l, true, true, heatSteps);
    let best = -Infinity;
    for (const o of this.opponents(color)) {
      const points = this.spendAll(o.color, {...l}, false).points;
      best = Math.max(best, this.score(o.color).total + points + this.thermalistChange(o.color, color, closer.heat));
    }
    return {
      margin: this.score(color).total + closer.points + this.thermalistChange(color, color, closer.heat) - best,
      heatSteps,
      finishes: this.tracks.stepsLeft(l) === 0,
    };
  }

  /* The Thermalist award, once somebody has funded it. */
  private thermalist(): FundedAwardModel | undefined {
    return this.view.game.awards.find((a) => a.name === 'Thermalist' && a.color !== undefined);
  }

  /*
   * VP that Thermalist gains the player with `color`, or loses it, when `spender` spends this much `heat`.
   *
   * An opponent of the one who ends the game is not expected to spend heat that wins it the award.
   */
  private thermalistChange(color: Color, spender: Color, heat: number): number {
    const scores = this.thermalist()?.scores;
    if (scores === undefined) {
      return 0;
    }
    const after = scores.map((s) => (s.color === spender ? {...s, score: s.score - heat} : s));
    return this.awardPoints(after, color) - this.awardPoints(scores, color);
  }

  /*
   * True when an opponent can finish the tracks alone this generation from what it visibly holds and would win by
   * doing so. A sensible opponent then ends the game, so this generation is likely the last.
   */
  public opponentCanCloseAndWin(): boolean {
    return this.opponents(this.me.color).some((o) => this.canEndAlone(o.color) && this.closingMargin(o.color) > 0);
  }

  /* VP per extra generation my engine makes beyond the best opponent's. Positive means a longer game helps me. */
  public playOnGain(): number {
    const others = this.opponents(this.me.color).map((o) => this.engine(o.color));
    return this.engine() - (others.length > 0 ? Math.max(...others) : 0);
  }

  /* True when I'm the one who benefits from a longer game. */
  public benefitsFromLongerGame(): boolean {
    return this.playOnGain() > 0;
  }

  /*
   * True when I'm sitting on far more cash than finishing costs: at least `finishCost` plus 40 M€, twice the finish
   * cost, and two generations of income. That only happens when nobody spends on the tracks.
   */
  private hoarding(finishCost: number): boolean {
    const cash = this.me.megacredits + (this.has(this.me, CardName.HELION) ? this.me.heat : 0);
    return cash >= finishCost + 40 && cash >= 2 * finishCost && cash >= 2 * this.income(this.me);
  }

  /*
   * Whether I should finish the global parameters this generation, and why.
   *
   * Closes only when I can finish alone, and then when (a) my closing margin is at least `closeMargin` and playing on
   * wouldn't raise my chance to win: the edge my engine gains per extra generation is below `playOnEdge` or below
   * `playOnRisk` of the margin; or (b) the safety valve: from generation `valveGeneration` on, I'd win by closing and
   * I'm hoarding cash far beyond the finish cost, which only happens when nobody spends on the tracks; or (c) the
   * game has reached `hardStop`, whatever the score, so two copies of the bot can't stand off forever.
   */
  public closeAdvice(): CloseAdvice {
    if (this.adviceCache !== undefined) {
      return this.adviceCache;
    }
    if (!this.canEndAlone()) {
      const gain = () => this.playOnGain();
      this.adviceCache = {
        close: false,
        reason: 'cannot',
        margin: NaN,
        get playOnGain() {
          return gain();
        },
      };
      return this.adviceCache;
    }
    const playOnGain = this.playOnGain();
    const margin = this.closingMargin();
    const advice = (close: boolean, reason: CloseAdvice['reason']): CloseAdvice => {
      this.adviceCache = {close, reason, margin, playOnGain};
      return this.adviceCache;
    };
    const generation = this.view.game.generation;
    if (generation >= this.params.hardStop) {
      return advice(true, 'hardStop');
    }
    if (margin > 0 && generation >= this.params.valveGeneration && this.hoarding(this.finish().finishCost)) {
      return advice(true, 'valve');
    }
    if (margin < this.params.closeMargin) {
      return advice(false, 'behind');
    }
    if (playOnGain >= this.params.playOnEdge && playOnGain > this.params.playOnRisk * margin) {
      return advice(false, 'playOn');
    }
    return advice(true, 'ahead');
  }

  /* True when I should finish the global parameters this generation. See `closeAdvice`. */
  public shouldClose(): boolean {
    return this.closeAdvice().close;
  }
}
