import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {CardResource} from '@/common/CardResource';
import {Tag} from '@/common/cards/Tag';
import {Color} from '@/common/Color';
import {MAX_AWARDS, MAX_MILESTONES} from '@/common/constants';
import {CITY_TILES, GREENERY_TILES} from '@/common/TileType';
import {SpaceType} from '@/common/boards/SpaceType';
import {Phase} from '@/common/Phase';
import {PartyName} from '@/common/turmoil/PartyName';
import {PlayerViewModel, PublicPlayerModel} from '@/common/models/PlayerModel';
import {cardInfo} from './cards';
import {Econ, Params} from './econ';
import {Race} from './race';

/* Tags counted one by one, in the order they are written. */
const TAGS: ReadonlyArray<Tag> = [
  Tag.BUILDING, Tag.SPACE, Tag.SCIENCE, Tag.POWER, Tag.EARTH, Tag.JOVIAN, Tag.VENUS,
  Tag.PLANT, Tag.MICROBE, Tag.ANIMAL, Tag.CITY, Tag.WILD, Tag.EVENT,
];

/* Collects named numbers in a fixed order. */
class Sheet {
  public readonly names: Array<string> = [];
  public readonly values: Array<number> = [];

  constructor(private readonly prefix = '') {}

  public add(name: string, value: number): void {
    this.names.push(this.prefix + name);
    this.values.push(value);
  }

  public append(other: Sheet): void {
    this.names.push(...other.names);
    this.values.push(...other.values);
  }
}

/*
 * A position in numbers, as one seat sees it: what the position judge learns from and is asked about.
 *
 * Built from the seat's view alone, so it holds public information and the seat's own hand, never an opponent's
 * hand or the deck. It describes the seat and its strongest opponent.
 */
export class Position {
  /* The names of `numbers`, in order. */
  public readonly names: ReadonlyArray<string>;
  /* Everything that is a quantity: stock, production, tags, tiles, tracks, races and the hand's worth. */
  public readonly numbers: ReadonlyArray<number>;
  /* The cards the seat has in play. */
  public readonly mine: ReadonlyArray<CardName>;
  /* The cards the opponent has in play. */
  public readonly theirs: ReadonlyArray<CardName>;
  /* The cards in the seat's hand that it may still be able to play. */
  public readonly hand: ReadonlyArray<CardName>;

  constructor(private readonly econ: Econ) {
    const view = econ.view;
    const me = econ.me;
    const them = Position.strongest(econ);
    const sheet = new Sheet();
    this.table(sheet, me, them);
    this.races(sheet, me, them);
    this.hand = this.handOf(sheet);
    sheet.append(this.seat('my ', me));
    sheet.append(this.seat('their ', them ?? me, them === undefined));
    this.names = sheet.names;
    this.numbers = sheet.values;
    this.mine = me.tableau.map((c) => c.name);
    this.theirs = view.players.length > 1 && them !== undefined ? them.tableau.map((c) => c.name) : [];
  }

  /* Describes the position `view` shows, priced with `params`. */
  public static of(view: PlayerViewModel, params: Params): Position {
    return new Position(new Econ(view, params));
  }

  /* The opponent with the best score so far, or undefined in a solo game. */
  private static strongest(econ: Econ): PublicPlayerModel | undefined {
    let best: PublicPlayerModel | undefined;
    let bestScore = -Infinity;
    for (const p of econ.opponents) {
      const score = econ.endGame.score(p.color).total;
      if (score > bestScore) {
        best = p;
        bestScore = score;
      }
    }
    return best;
  }

  /* What both seats share: the tracks, the clock, whose move it is and which rules are on. */
  private table(sheet: Sheet, me: PublicPlayerModel, them: PublicPlayerModel | undefined): void {
    const econ = this.econ;
    const game = econ.view.game;
    const passed = (p: PublicPlayerModel | undefined) => (p !== undefined && game.passedPlayers.includes(p.color) ? 1 : 0);
    const acting = game.phase === Phase.ACTION ? 1 : 0;
    const expansions = game.gameOptions.expansions;
    sheet.add('generation', game.generation);
    sheet.add('temperature left', econ.tempSteps);
    sheet.add('oxygen left', econ.oxygenSteps);
    sheet.add('oceans left', econ.oceanSteps);
    sheet.add('venus left', econ.venusSteps);
    sheet.add('steps left', econ.stepsLeft);
    sheet.add('generations left', econ.gensLeft);
    sheet.add('last generation chance', econ.lastGenerationChance);
    sheet.add('empty land', game.spaces.filter((s) => econ.board.isOpenLand(s)).length);
    sheet.add('acting', acting);
    sheet.add('my turn', acting === 1 && me.isActive ? 1 : 0);
    sheet.add('i passed', acting * passed(me));
    sheet.add('they passed', acting * passed(them));
    sheet.add('i go first', econ.view.players[0].color === me.color ? 1 : 0);
    sheet.add('venus on', expansions.venus ? 1 : 0);
    sheet.add('colonies on', expansions.colonies ? 1 : 0);
    sheet.add('turmoil on', expansions.turmoil ? 1 : 0);
    for (const party of Object.values(PartyName)) {
      sheet.add(`${party} rule`, game.turmoil?.ruling === party ? 1 : 0);
      sheet.add(`${party} dominant`, game.turmoil?.dominant === party ? 1 : 0);
    }
  }

  /* Where the milestones and awards stand between the two seats. */
  private races(sheet: Sheet, me: PublicPlayerModel, them: PublicPlayerModel | undefined): void {
    const econ = this.econ;
    const game = econ.view.game;
    const race = new Race(econ);
    const claimed = game.milestones.filter((m) => m.color !== undefined).length;
    sheet.add('milestones open', MAX_MILESTONES - claimed);
    for (const [who, p] of [['my', me], ['their', them]] as const) {
      const progress: Array<number> = [];
      let claimable = 0;
      for (const m of game.milestones) {
        const s = p === undefined ? undefined : m.scores.find((x) => x.color === p.color);
        if (m.color !== undefined || s === undefined) {
          continue;
        }
        if (s.claimable) {
          claimable++;
          continue;
        }
        const threshold = Race.threshold(m.name, game.turmoil !== undefined);
        progress.push(threshold === undefined || threshold <= 0 ? 0 : Math.max(0, Math.min(1, s.score / threshold)));
      }
      progress.sort((a, b) => b - a);
      sheet.add(`${who} claimable milestones`, claimable);
      sheet.add(`${who} nearest milestone`, progress[0] ?? 0);
      sheet.add(`${who} second milestone`, progress[1] ?? 0);
    }
    const funded = game.awards.filter((a) => a.color !== undefined);
    sheet.add('awards open', MAX_AWARDS - funded.length);
    let outlook = 0;
    for (const a of funded) {
      outlook += 2 * race.awardChance(a.name) - 1;
    }
    sheet.add('funded awards outlook', outlook);
    const open = funded.length >= MAX_AWARDS ? [] : game.awards.filter((a) => a.color === undefined).map((a) => race.awardChance(a.name));
    open.sort((a, b) => b - a);
    sheet.add('my best open award', open[0] ?? 0.5);
    sheet.add('my second open award', open[1] ?? 0.5);
    sheet.add('their best open award', 1 - (open[open.length - 1] ?? 0.5));
    sheet.add('their second open award', 1 - (open[open.length - 2] ?? 0.5));
  }

  /* What the seat holds in hand. Returns the cards that can still be played. */
  private handOf(sheet: Sheet): ReadonlyArray<CardName> {
    const econ = this.econ;
    const live: Array<CardName> = [];
    const worth: Array<number> = [];
    let dead = 0;
    let ready = 0;
    let cost = 0;
    let building = 0;
    let space = 0;
    for (const c of econ.view.cardsInHand) {
      const info = cardInfo(c.name);
      if (info === undefined) {
        continue;
      }
      const requirements = econ.requirements(info);
      if (requirements.impossible) {
        dead++;
        continue;
      }
      live.push(c.name);
      if (requirements.delay === 0) {
        ready++;
      }
      const price = c.calculatedCost ?? info.cost;
      const potential = econ.cardPotential(c.name, price);
      if (potential > 0) {
        worth.push(potential);
        cost += price;
        building += info.tags.includes(Tag.BUILDING) ? price : 0;
        space += info.tags.includes(Tag.SPACE) ? price : 0;
      }
    }
    worth.sort((a, b) => b - a);
    sheet.add('hand dead', dead);
    sheet.add('hand ready', ready);
    sheet.add('hand good', worth.length);
    sheet.add('hand cost', cost);
    sheet.add('hand building cost', building);
    sheet.add('hand space cost', space);
    sheet.add('hand worth', worth.reduce((acc, w) => acc + w, 0));
    sheet.add('hand best', worth[0] ?? 0);
    sheet.add('hand second', worth[1] ?? 0);
    sheet.add('hand third', worth[2] ?? 0);
    return live;
  }

  /* What one player has in front of them. All zeros when `absent`. */
  private seat(prefix: string, p: PublicPlayerModel, absent = false): Sheet {
    const econ = this.econ;
    const score = econ.endGame.score(p.color);
    const sheet = new Sheet(prefix);
    const add = (name: string, value: number) => sheet.add(name, absent ? 0 : value);
    add('tr', p.terraformRating);
    add('megacredits', p.megacredits);
    add('steel', p.steel);
    add('titanium', p.titanium);
    add('plants', p.plants);
    add('energy', p.energy);
    add('heat', p.heat);
    add('megacredit production', p.megacreditProduction);
    add('steel production', p.steelProduction);
    add('titanium production', p.titaniumProduction);
    add('plant production', p.plantProduction);
    add('energy production', p.energyProduction);
    add('heat production', p.heatProduction);
    add('steel value', p.steelValue);
    add('titanium value', p.titaniumValue);
    add('hand size', p.cardsInHandNbr);
    for (const tag of TAGS) {
      add(`${tag} tags`, p.tags[tag] ?? 0);
    }
    add('greeneries', score.greenery);
    add('city points', score.city);
    add('card points', score.cards);
    add('milestones', score.milestones / 5);
    add('score', score.total);
    add('cities', p.citiesCount);
    add('colonies', p.coloniesCount);
    add('fleets', p.fleetSize);
    add('influence', p.influence);
    this.cardsInPlay(add, p);
    this.map(add, p.color);
    add('plants per greenery', econ.endGame.plantsPerGreenery(p.color));
    add('engine', econ.endGame.engine(p.color));
    add('last generation gain', econ.endGame.lastGenerationGain(p.color));
    add('actions left', p.availableBlueCardActionCount);
    return sheet;
  }

  /* Counts a player's played cards by kind, and what sits on them. */
  private cardsInPlay(add: (name: string, value: number) => void, p: PublicPlayerModel): void {
    const resources: Partial<Record<CardResource, number>> = {};
    let automated = 0;
    let active = 0;
    let actions = 0;
    let discount = 0;
    for (const c of p.tableau) {
      const info = cardInfo(c.name);
      if (info === undefined) {
        continue;
      }
      automated += info.type === CardType.AUTOMATED ? 1 : 0;
      active += info.type === CardType.ACTIVE ? 1 : 0;
      actions += info.actionBehavior !== undefined || info.hasCodedAction ? 1 : 0;
      const d = info.card.cardDiscount;
      for (const x of d === undefined ? [] : Array.isArray(d) ? d : [d]) {
        discount += x.tag === undefined ? x.amount : 0;
      }
      const type = info.card.resourceType;
      if (type !== undefined) {
        resources[type] = (resources[type] ?? 0) + (c.resources ?? 0);
      }
    }
    add('automated cards', automated);
    add('active cards', active);
    add('actions', actions);
    add('discount', discount);
    add('microbes', resources[CardResource.MICROBE] ?? 0);
    add('animals', resources[CardResource.ANIMAL] ?? 0);
    add('floaters', resources[CardResource.FLOATER] ?? 0);
  }

  /* Counts the open land around a player's cities, where its greeneries would score twice, and next to its tiles. */
  private map(add: (name: string, value: number) => void, color: Color): void {
    const econ = this.econ;
    let single = 0;
    let double = 0;
    let border = 0;
    for (const s of econ.view.game.spaces) {
      if (s.spaceType === SpaceType.COLONY || !econ.board.isOpenLand(s)) {
        continue;
      }
      let cities = 0;
      let own = 0;
      for (const a of econ.board.adjacent(s.id)) {
        if (a.color !== color || a.tileType === undefined) {
          continue;
        }
        if (CITY_TILES.has(a.tileType)) {
          cities++;
        }
        if (CITY_TILES.has(a.tileType) || GREENERY_TILES.has(a.tileType)) {
          own++;
        }
      }
      single += cities === 1 ? 1 : 0;
      double += cities > 1 ? 1 : 0;
      border += own > 0 ? 1 : 0;
    }
    add('open city hexes', single);
    add('open double city hexes', double);
    add('open border hexes', border);
  }
}
