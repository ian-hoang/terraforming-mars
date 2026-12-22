import {SpaceModel} from '@/common/models/SpaceModel';
import {SpaceType} from '@/common/boards/SpaceType';
import {SpaceId} from '@/common/Types';
import {TileType} from '@/common/TileType';
import {Color} from '@/common/Color';

// Same layout the server's BoardBuilder uses for every standard 61-space map.
const STANDARD_TILES_PER_ROW = [5, 6, 7, 8, 9, 8, 7, 6, 5];

type Coord = {x: number, y: number};

/* A read-only view of Mars built from the public board model, with hex adjacency. */
export class BoardView {
  private readonly byId = new Map<SpaceId, SpaceModel>();
  private readonly coords = new Map<SpaceId, Coord>();
  private readonly byCoord = new Map<string, SpaceModel>();
  private readonly adjacentCache = new Map<SpaceId, ReadonlyArray<SpaceModel>>();

  constructor(spaces: ReadonlyArray<SpaceModel>) {
    const mars = spaces.filter((s) => s.spaceType !== SpaceType.COLONY && /^\d+$/.test(s.id));
    mars.sort((a, b) => Number(a.id) - Number(b.id));
    for (const s of spaces) {
      this.byId.set(s.id, s);
    }
    // Only lay out coordinates for the standard map shape; other shapes just get no adjacency.
    if (mars.length === 61) {
      let idx = 0;
      for (let row = 0; row < STANDARD_TILES_PER_ROW.length; row++) {
        const count = STANDARD_TILES_PER_ROW[row];
        const xOffset = 9 - count;
        for (let i = 0; i < count; i++) {
          const space = mars[idx++];
          const c = {x: xOffset + i, y: row};
          this.coords.set(space.id, c);
          this.byCoord.set(`${c.x},${c.y}`, space);
        }
      }
    }
  }

  public get(id: SpaceId): SpaceModel | undefined {
    return this.byId.get(id);
  }

  public adjacent(id: SpaceId): ReadonlyArray<SpaceModel> {
    const cached = this.adjacentCache.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const c = this.coords.get(id);
    if (c === undefined) {
      return [];
    }
    // Mirrors Board.computeAdjacentSpaces.
    const middle = 4;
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
    const result: Array<SpaceModel> = [];
    for (const [x, y] of [tl, tr, [c.x + 1, c.y], br, bl, [c.x - 1, c.y]]) {
      const s = this.byCoord.get(`${x},${y}`);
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

  public ownedBy(s: SpaceModel, color: Color): boolean {
    return s.color === color;
  }
}
