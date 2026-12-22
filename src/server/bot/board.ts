import {SpaceModel} from '@/common/models/SpaceModel';
import {SpaceType} from '@/common/boards/SpaceType';
import {SpaceId} from '@/common/Types';
import {TileType} from '@/common/TileType';
import {Color} from '@/common/Color';

// Same layout the server's BoardBuilder uses for every standard 61-space map.
const STANDARD_TILES_PER_ROW = [5, 6, 7, 8, 9, 8, 7, 6, 5];

type Coord = {x: number, y: number};

/* Neighbour ids for each space of a map layout, keyed by the layout's space ids. Layouts never change. */
const adjacencyByLayout = new Map<string, ReadonlyMap<SpaceId, ReadonlyArray<SpaceId>>>();

/* Computes which spaces touch which, mirroring Board.computeAdjacentSpaces. Other map shapes get no adjacency. */
function computeAdjacency(mars: ReadonlyArray<SpaceModel>): ReadonlyMap<SpaceId, ReadonlyArray<SpaceId>> {
  const result = new Map<SpaceId, ReadonlyArray<SpaceId>>();
  if (mars.length !== 61) {
    return result;
  }
  const coords = new Map<SpaceId, Coord>();
  const byCoord = new Map<string, SpaceId>();
  let idx = 0;
  for (let row = 0; row < STANDARD_TILES_PER_ROW.length; row++) {
    const count = STANDARD_TILES_PER_ROW[row];
    const xOffset = 9 - count;
    for (let i = 0; i < count; i++) {
      const space = mars[idx++];
      const c = {x: xOffset + i, y: row};
      coords.set(space.id, c);
      byCoord.set(`${c.x},${c.y}`, space.id);
    }
  }
  const middle = 4;
  for (const [id, c] of coords) {
    const tl = [c.x, c.y - 1];
    const tr = [c.x, c.y - 1];
    const bl = [c.x, c.y + 1];
    const br = [c.x, c.y + 1];
    if (c.y < middle) {
      bl[0]--;
      tr[0]++;
    } else if (c.y === middle) {
      br[0]++;
      tr[0]++;
    } else {
      br[0]++;
      tl[0]--;
    }
    const neighbours: Array<SpaceId> = [];
    for (const [x, y] of [tl, tr, [c.x + 1, c.y], br, bl, [c.x - 1, c.y]]) {
      const s = byCoord.get(`${x},${y}`);
      if (s !== undefined) {
        neighbours.push(s);
      }
    }
    result.set(id, neighbours);
  }
  return result;
}

/* A read-only view of Mars built from the public board model, with hex adjacency. */
export class BoardView {
  private static readonly views = new WeakMap<ReadonlyArray<SpaceModel>, BoardView>();
  private readonly byId = new Map<SpaceId, SpaceModel>();
  private readonly adjacency: ReadonlyMap<SpaceId, ReadonlyArray<SpaceId>>;
  private readonly adjacentCache = new Map<SpaceId, ReadonlyArray<SpaceModel>>();

  constructor(spaces: ReadonlyArray<SpaceModel>) {
    const mars: Array<SpaceModel> = [];
    for (const s of spaces) {
      this.byId.set(s.id, s);
      if (s.spaceType !== SpaceType.COLONY && /^\d+$/.test(s.id)) {
        mars.push(s);
      }
    }
    mars.sort((a, b) => Number(a.id) - Number(b.id));
    const key = mars.map((s) => s.id).join(',');
    let adjacency = adjacencyByLayout.get(key);
    if (adjacency === undefined) {
      adjacency = computeAdjacency(mars);
      adjacencyByLayout.set(key, adjacency);
    }
    this.adjacency = adjacency;
  }

  /* The view of these spaces, shared by everyone who asks about the same array. */
  public static of(spaces: ReadonlyArray<SpaceModel>): BoardView {
    let view = this.views.get(spaces);
    if (view === undefined) {
      view = new BoardView(spaces);
      this.views.set(spaces, view);
    }
    return view;
  }

  public get(id: SpaceId): SpaceModel | undefined {
    return this.byId.get(id);
  }

  public adjacent(id: SpaceId): ReadonlyArray<SpaceModel> {
    const cached = this.adjacentCache.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const result: Array<SpaceModel> = [];
    for (const n of this.adjacency.get(id) ?? []) {
      const s = this.byId.get(n);
      if (s !== undefined) {
        result.push(s);
      }
    }
    this.adjacentCache.set(id, result);
    return result;
  }

  public isOcean(s: SpaceModel): boolean {
    return s.tileType === TileType.OCEAN;
  }

  public isGreenery(s: SpaceModel): boolean {
    return s.tileType === TileType.GREENERY;
  }

  /* Cities, including special city tiles like the Capital. */
  public isCity(s: SpaceModel): boolean {
    return s.tileType === TileType.CITY || s.tileType === TileType.CAPITAL;
  }

  public isEmptyLand(s: SpaceModel): boolean {
    return s.tileType === undefined && (s.spaceType === SpaceType.LAND || s.spaceType === SpaceType.COVE);
  }

  /* True for empty land that ordinary greeneries and cities may use: any but the space kept for Noctis City. */
  public isOpenLand(s: SpaceModel): boolean {
    return this.isEmptyLand(s) && s.highlight !== 'noctis';
  }

  public ownedBy(s: SpaceModel, color: Color): boolean {
    return s.color === color;
  }
}
