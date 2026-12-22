import {PublicPlayerModel} from '@/common/models/PlayerModel';
import {SpaceModel} from '@/common/models/SpaceModel';
import {SpaceType} from '@/common/boards/SpaceType';
import {SpaceId} from '@/common/Types';
import {Color} from '@/common/Color';
import {cardInfo} from './cards';
import {Econ, TileKind} from './econ';

/* How much a player shuns a space for each other player's city next to it, against 1 for each of its own. */
const SHARED_CITY_AVERSION = 1;

/* One empty land space as one player sees it. */
type Slot = {
  readonly id: SpaceId;
  /* The player's cities next to the space. */
  readonly own: number;
  /* How much the player wants a greenery there: its own cities next to it, less the other players'. */
  readonly desire: number;
};

/* One player's expected greeneries and where they go. */
type Plan = {
  /* Greeneries the player is still expected to place. */
  readonly greeneries: number;
  /* Spaces the player wants for their adjacency, best first. */
  readonly slots: ReadonlyArray<Slot>;
  /* VP the player expects from its future greeneries next to its own cities. */
  readonly points: number;
  /* Share of each space the player's greeneries take, 0 to 1. */
  readonly share: ReadonlyMap<SpaceId, number>;
};

/* A tile about to land on the map, as it changes one player's slots. */
type Change = {
  /* The space the tile covers. */
  readonly removed: SpaceId;
  /* The open land around the tile whose city counts change. */
  readonly neighbours: ReadonlyArray<SpaceId>;
  /* Cities the player gains next to each of `neighbours`. */
  readonly own: number;
  /* Other players' cities that appear next to each of `neighbours`. */
  readonly others: number;
};

/* Orders slots best first: most wanted, then most VP, then by id so the order never depends on the input. */
function bySlot(a: Slot, b: Slot): number {
  if (a.desire !== b.desire) {
    return b.desire - a.desire;
  }
  if (a.own !== b.own) {
    return b.own - a.own;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/* Spreads `greeneries` over `slots` best first, telling `visit` the share each slot gets. Spare greeneries go to slots worth nothing. */
function allocate(slots: ReadonlyArray<Slot>, greeneries: number, visit: (slot: Slot, share: number) => void): void {
  let left = greeneries;
  for (const slot of slots) {
    if (left <= 0) {
      return;
    }
    const share = Math.min(1, left);
    visit(slot, share);
    left -= share;
  }
}

/* VP a player's greeneries score through its own cities when spread over `slots`. */
function pointsOf(slots: ReadonlyArray<Slot>, greeneries: number): number {
  let points = 0;
  allocate(slots, greeneries, (slot, share) => points += slot.own * share);
  return points;
}

/*
 * The race for the map, read from the public board: where each player will put its greeneries, which city sites
 * are worth the most, and what a tile on a given space gains the bot or costs its opponents.
 *
 * Every player is assumed to put its future greeneries on the empty land next to the most of its own cities and the
 * fewest of everyone else's. All results are in VP.
 */
export class Territory {
  /* Empty land open to ordinary tiles. */
  private readonly open = new Set<SpaceId>();
  /* For each open space, the owners of the cities next to it, once per city. Neutral cities have no owner. */
  private readonly cityOwners = new Map<SpaceId, ReadonlyArray<Color | undefined>>();
  /* For each space where a city looks legal, the greeneries next to it. */
  private readonly hot = new Map<SpaceId, number>();
  /* The spaces in `hot`, most greeneries first. */
  private readonly hotRanked: ReadonlyArray<SpaceId>;
  private readonly plans = new Map<Color, Plan>();
  private readonly cityGainCache = new Map<SpaceId, number>();
  private readonly denialCache = new Map<string, number>();
  private readonly exposureCache = new Map<SpaceId, number>();
  private meCityChanceCache: number | undefined;

  constructor(private readonly econ: Econ) {
    const board = econ.board;
    for (const s of econ.view.game.spaces) {
      if (!board.isOpenLand(s)) {
        continue;
      }
      this.open.add(s.id);
      const owners: Array<Color | undefined> = [];
      let greeneries = 0;
      for (const a of board.adjacent(s.id)) {
        if (board.isCity(a)) {
          owners.push(a.color);
        } else if (board.isGreenery(a)) {
          greeneries++;
        }
      }
      this.cityOwners.set(s.id, owners);
      if (owners.length === 0) {
        this.hot.set(s.id, greeneries);
      }
    }
    this.hotRanked = [...this.hot.keys()].sort((a, b) => (this.hot.get(b) ?? 0) - (this.hot.get(a) ?? 0) || (a < b ? -1 : 1));
  }

  /* Chance that some opponent puts a city on the best city site before the game ends. */
  private get opponentCityChance(): number {
    const opponents = this.econ.opponents.length;
    return Math.min(1, opponents * 0.5 * (1 - Math.exp(-this.econ.gensLeft / 3)));
  }

  /* Chance that the bot puts a city on the best city site: likely when it holds a card that places one on Mars. */
  private get myCityChance(): number {
    if (this.meCityChanceCache === undefined) {
      const board = this.econ.board;
      const holds = this.econ.view.cardsInHand.some((c) => {
        const city = cardInfo(c.name)?.behavior?.city;
        return city !== undefined && (city.space === undefined || board.get(city.space)?.spaceType !== SpaceType.COLONY);
      });
      this.meCityChanceCache = holds ? 0.8 : 0.25 * (1 - Math.exp(-this.econ.gensLeft / 3));
    }
    return this.meCityChanceCache;
  }

  /* Greeneries `p` is still expected to place: from plants, plant production, and money at the end. */
  private greeneriesOf(p: PublicPlayerModel): number {
    const perGreenery = Math.max(1, this.econ.endGame.plantsPerGreenery(p.color));
    const late = Math.min(3, Math.max(0.5, 0.7 * (p.megacreditProduction + p.terraformRating) / 23));
    return (p.plants + Math.max(0, p.plantProduction) * this.econ.gensLeft) / perGreenery + late;
  }

  /* A slot for `color` on open space `id`, with `own` and `others` extra cities around it, or undefined when unwanted. */
  private slot(color: Color, id: SpaceId, own: number, others: number): Slot | undefined {
    let n = own;
    let m = others;
    for (const owner of this.cityOwners.get(id) ?? []) {
      if (owner === color) {
        n++;
      } else {
        m++;
      }
    }
    const desire = n - SHARED_CITY_AVERSION * m;
    return desire > 0 ? {id, own: n, desire} : undefined;
  }

  /* The greenery plan of the player with `color`, as the map stands. */
  private plan(color: Color): Plan {
    const cached = this.plans.get(color);
    if (cached !== undefined) {
      return cached;
    }
    const player = this.econ.view.players.find((p) => p.color === color);
    const greeneries = player === undefined ? 0 : this.greeneriesOf(player);
    const slots: Array<Slot> = [];
    for (const id of this.open) {
      const slot = this.slot(color, id, 0, 0);
      if (slot !== undefined) {
        slots.push(slot);
      }
    }
    slots.sort(bySlot);
    let points = 0;
    const share = new Map<SpaceId, number>();
    allocate(slots, greeneries, (slot, s) => {
      points += slot.own * s;
      share.set(slot.id, s);
    });
    const plan = {greeneries, slots, points, share};
    this.plans.set(color, plan);
    return plan;
  }

  /* The slots of the player with `color` once `change` is on the map, best first. */
  private replan(color: Color, change: Change): Array<Slot> {
    const touched = new Set(change.neighbours);
    touched.add(change.removed);
    const slots = this.plan(color).slots.filter((s) => !touched.has(s.id));
    for (const id of change.neighbours) {
      const slot = this.slot(color, id, change.own, change.others);
      if (slot !== undefined) {
        slots.push(slot);
      }
    }
    return slots.sort(bySlot);
  }

  /* The open land next to `space`, not counting `space` itself. */
  private openNeighbours(space: SpaceModel): Array<SpaceId> {
    return this.econ.board.adjacent(space.id).filter((a) => this.open.has(a.id)).map((a) => a.id);
  }

  /* The most greeneries next to a city site other than the spaces in `excluded`. */
  private bestHotExcept(excluded: ReadonlySet<SpaceId>): number {
    for (const id of this.hotRanked) {
      if (!excluded.has(id)) {
        return this.hot.get(id) ?? 0;
      }
    }
    return 0;
  }

  /*
   * VP the bot can expect from greeneries around a new city of its own on `space`.
   *
   * Counts the greeneries its own plan adds or moves next to the city, and those its opponents still want there.
   * Greeneries already on the map are not included.
   */
  public cityGain(space: SpaceModel): number {
    const cached = this.cityGainCache.get(space.id);
    if (cached !== undefined) {
      return cached;
    }
    const neighbours = this.openNeighbours(space);
    const me = this.econ.me.color;
    const mine = this.plan(me);
    let gain = pointsOf(this.replan(me, {removed: space.id, neighbours, own: 1, others: 0}), mine.greeneries) - mine.points;
    const around = new Set(neighbours);
    for (const q of this.econ.opponents) {
      const slots = this.replan(q.color, {removed: space.id, neighbours, own: 0, others: 1});
      allocate(slots, this.plan(q.color).greeneries, (slot, share) => {
        if (around.has(slot.id)) {
          gain += share;
        }
      });
    }
    this.cityGainCache.set(space.id, gain);
    return gain;
  }

  /*
   * VP the bot's opponents lose, all told, when the bot puts a tile of `kind` on `space`.
   *
   * A tile takes a greenery slot away; a city also shares the slots around it. A land tile on a city site next to
   * greeneries takes that site from an opponent who might have built there.
   */
  public denial(space: SpaceModel, kind: TileKind): number {
    const key = `${kind}:${space.id}`;
    const cached = this.denialCache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const city = kind === 'city';
    const neighbours = city ? this.openNeighbours(space) : [];
    let lost = 0;
    for (const q of this.econ.opponents) {
      const plan = this.plan(q.color);
      lost += plan.points - pointsOf(this.replan(q.color, {removed: space.id, neighbours, own: 0, others: 1}), plan.greeneries);
    }
    const hot = this.hot.get(space.id);
    if (kind !== 'ocean' && hot !== undefined && this.econ.opponents.length > 0) {
      const excluded = new Set(neighbours);
      excluded.add(space.id);
      lost += this.opponentCityChance * Math.max(0, hot - this.bestHotExcept(excluded));
    }
    this.denialCache.set(key, lost);
    return lost;
  }

  /*
   * VP the bot expects from the better city site a greenery on `space` makes, or loses when an opponent is the
   * likelier one to build there.
   *
   * The site `space` itself stops being a city site; that loss to opponents is part of `denial`.
   */
  public exposure(space: SpaceModel): number {
    const cached = this.exposureCache.get(space.id);
    if (cached !== undefined) {
      return cached;
    }
    const before = this.bestHotExcept(new Set([space.id]));
    let after = before;
    for (const a of this.econ.board.adjacent(space.id)) {
      const hot = this.hot.get(a.id);
      if (hot !== undefined) {
        after = Math.max(after, hot + 1);
      }
    }
    const result = (after - before) * (this.myCityChance - this.econ.attack() * this.opponentCityChance);
    this.exposureCache.set(space.id, result);
    return result;
  }

  /* Share of `space`, 0 to 1, that the greeneries of the player with `color` are expected to take. */
  public fillChance(space: SpaceModel, color: Color): number {
    return this.plan(color).share.get(space.id) ?? 0;
  }
}
