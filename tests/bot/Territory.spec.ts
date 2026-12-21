import {expect} from 'chai';
import {DEFAULT_PARAMS, Econ, Params, TileKind} from '@/server/bot/econ';
import {Server} from '@/server/models/ServerModel';
import {IGame} from '@/server/IGame';
import {Space} from '@/server/boards/Space';
import {SpaceType} from '@/common/boards/SpaceType';
import {TileType} from '@/common/TileType';
import {Resource} from '@/common/Resource';
import {SpaceModel} from '@/common/models/SpaceModel';
import {DomedCrater} from '@/server/cards/base/DomedCrater';
import {Tardigrades} from '@/server/cards/base/Tardigrades';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {addCity, addGreenery} from '../TestingUtils';

describe('Territory', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [game, player, player2] = testGame(2);
    player.cardsInHand.length = 0;
  });

  function econ(params: Partial<Params> = {}): Econ {
    return new Econ(Server.getPlayerModel(player), {...DEFAULT_PARAMS, ...params});
  }

  function model(e: Econ, space: Space): SpaceModel {
    const result = e.board.get(space.id);
    if (result === undefined) {
      throw new Error(`No space ${space.id}`);
    }
    return result;
  }

  function isEmptyLand(s: Space): boolean {
    return s.spaceType === SpaceType.LAND && s.tile === undefined;
  }

  function neighbours(s: Space): ReadonlyArray<Space> {
    return game.board.getAdjacentSpaces(s);
  }

  function shared(a: Space, b: Space): number {
    const around = new Set(neighbours(a).map((s) => s.id));
    return neighbours(b).filter((s) => around.has(s.id) && isEmptyLand(s)).length;
  }

  /* A city site with all six neighbours empty land and nothing printed on it. */
  function openSite(exclude: ReadonlyArray<Space> = []): Space {
    const site = game.board.getAvailableSpacesForCity(player).find((s) =>
      neighbours(s).length === 6 && neighbours(s).every(isEmptyLand) && exclude.every((x) => x.id !== s.id && shared(x, s) === 0 && !neighbours(x).includes(s)));
    if (site === undefined) {
      throw new Error('No open site');
    }
    return site;
  }

  /* A city site two spaces from `city`, sharing at least two empty neighbours with it. */
  function nearSite(city: Space): Space {
    const site = game.board.getAvailableSpacesForCity(player).find((s) => shared(city, s) >= 2);
    if (site === undefined) {
      throw new Error('No near site');
    }
    return site;
  }

  /* A city site sharing no neighbours with any of `cities`. */
  function farSite(cities: ReadonlyArray<Space>): Space {
    const site = game.board.getAvailableSpacesForCity(player).find((s) =>
      cities.every((c) => shared(c, s) === 0 && !neighbours(c).some((n) => neighbours(n).includes(s))));
    if (site === undefined) {
      throw new Error('No far site');
    }
    return site;
  }

  it('values a city sharing greenery slots above a far one when the bot expects several greeneries', () => {
    // About three greeneries: fewer than the first city's open slots.
    player.production.add(Resource.PLANTS, 2);
    const first = addCity(player, openSite().id);
    const near = nearSite(first);
    const far = farSite([first]);
    const e = econ();

    expect(e.territory.cityGain(model(e, near))).gt(e.territory.cityGain(model(e, far)) + 1);
  });

  it('expects almost nothing from a second city when the bot expects almost no greeneries', () => {
    const first = addCity(player, openSite().id);
    const far = farSite([first]);
    const e = econ();

    expect(e.territory.cityGain(model(e, far))).closeTo(0, 0.01);
  });

  it('counts the greenery slots a city takes from the opponent', () => {
    player2.production.add(Resource.PLANTS, 4);
    const theirs = addCity(player2, openSite().id);
    const near = nearSite(theirs);
    const far = farSite([theirs]);
    const e = econ();

    expect(e.territory.denial(model(e, near), 'city')).gt(0.5);
    expect(e.territory.denial(model(e, far), 'city')).eq(0);
  });

  /* A space where a greenery gives a city site its third neighbouring greenery. */
  function thirdGreenerySpot(): Space {
    const [a, b, c] = neighbours(openSite());
    addGreenery(player2, a.id);
    addGreenery(player2, b.id);
    return c;
  }

  it('sees a greenery that makes a three-greenery city site as exposed when the bot holds no city card', () => {
    const spot = thirdGreenerySpot();
    player.cardsInHand.push(new Tardigrades());
    const e = econ();

    expect(e.territory.exposure(model(e, spot))).lt(0);
  });

  it('sees a greenery that makes a three-greenery city site as a chance when the bot holds a city card', () => {
    const spot = thirdGreenerySpot();
    player.cardsInHand.push(new DomedCrater());
    const e = econ();

    expect(e.territory.exposure(model(e, spot))).gt(0);
  });

  it('prices sites as before with both switches off', () => {
    player.production.add(Resource.PLANTS, 4);
    player2.production.add(Resource.PLANTS, 4);
    const mine = addCity(player, openSite().id);
    const theirs = addCity(player2, openSite([mine]).id);
    addGreenery(player2, neighbours(theirs)[0].id);
    const e = econ({mapPlanning: 0, mapDenial: 0});
    const vp = e.vp();
    const fill = Math.min(0.4, 0.05 + 0.08 * e.gensLeft);
    const count = (s: Space, tile: TileType) => neighbours(s).filter((n) => n.tile?.tileType === tile).length;
    const value = (s: Space, kind: TileKind) => e.siteValue(model(e, s), kind);

    const city = game.board.getAvailableSpacesForCity(player).find((s) => s.bonus.length === 0 && count(s, TileType.GREENERY) > 0);
    if (city === undefined) {
      throw new Error('No city site');
    }
    const empty = neighbours(city).filter(isEmptyLand).length;
    expect(value(city, 'city')).closeTo(2 * count(city, TileType.OCEAN) + vp * count(city, TileType.GREENERY) + vp * fill * empty, 1e-9);

    const greenery = neighbours(mine).find((s) => isEmptyLand(s) && s.bonus.length === 0);
    if (greenery === undefined) {
      throw new Error('No greenery site');
    }
    expect(value(greenery, 'greenery')).closeTo(2 * count(greenery, TileType.OCEAN) + vp + 0.3, 1e-9);

    const water = game.board.getAvailableSpacesForOcean(player).find((s) => s.bonus.length === 0);
    if (water === undefined) {
      throw new Error('No ocean site');
    }
    const theirTiles = neighbours(water).filter((n) => n.player === player2).length;
    expect(value(water, 'ocean')).closeTo(2 * count(water, TileType.OCEAN) - 0.5 * theirTiles, 1e-9);

    const on = econ({mapPlanning: 1, mapDenial: 1, mapPricing: 1});
    expect(on.siteValue(model(on, city), 'city')).not.closeTo(value(city, 'city'), 0.01);
  });

  it('uses the map terms only to choose the hex when mapPricing is off', () => {
    player.production.add(Resource.PLANTS, 2);
    player2.production.add(Resource.PLANTS, 2);
    const mine = addCity(player, openSite().id);
    addCity(player2, openSite([mine]).id);
    const off = econ();
    const on = econ({mapPlanning: 1, mapDenial: 1, mapPricing: 0});
    const priced = econ({mapPlanning: 1, mapDenial: 1, mapPricing: 1});

    expect(on.bestSite('city')?.id).not.eq(off.bestSite('city')?.id);
    expect(on.city()).eq(off.city());
    for (const site of on.legalSites('city')) {
      expect(on.siteValue(site, 'city')).eq(off.siteValue(site, 'city'));
      expect(priced.siteValue(site, 'city')).eq(on.siteRank(site, 'city'));
    }
  });
});
