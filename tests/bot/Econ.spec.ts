import {expect} from 'chai';
import {DEFAULT_PARAMS, Econ, Params} from '@/server/bot/econ';
import {cardInfo, CardInfo} from '@/server/bot/cards';
import {Server} from '@/server/models/ServerModel';
import {IGame} from '@/server/IGame';
import {CardName} from '@/common/cards/CardName';
import {Tag} from '@/common/cards/Tag';
import {Resource} from '@/common/Resource';
import {Phase} from '@/common/Phase';
import {LargeConvoy} from '@/server/cards/base/LargeConvoy';
import {ImportedHydrogen} from '@/server/cards/base/ImportedHydrogen';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {addCity, addOcean, maxOutOceans, setOxygenLevel, setTemperature} from '../TestingUtils';

describe('Econ', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [game, player, player2] = testGame(2);
  });

  function econ(params: Partial<Params> = {}): Econ {
    return new Econ(Server.getPlayerModel(player), {...DEFAULT_PARAMS, ...params});
  }

  function info(name: CardName): CardInfo {
    const result = cardInfo(name);
    if (result === undefined) {
      throw new Error(`No card ${name}`);
    }
    return result;
  }

  it('counts the 0 C ocean in a temperature step', () => {
    setTemperature(game, -2);
    const e = econ();

    expect(e.tempStep()).gt(2 * e.tr());
  });

  it('counts the 8% temperature step and the 0 C ocean behind it in an oxygen step', () => {
    setOxygenLevel(game, 7);
    setTemperature(game, -2);
    const e = econ();

    expect(e.oxygenStep()).gt(3 * e.tr());
  });

  it('counts only opponents\' tags for `others`', () => {
    player.tagsForTest = {[Tag.SPACE]: 5};
    player2.tagsForTest = {[Tag.SPACE]: 2};

    expect(econ().count({tag: Tag.SPACE, others: true})).eq(2);
  });

  it('counts everyone\'s cities by default', () => {
    addCity(player);
    addCity(player2);

    expect(econ().count({cities: {}})).eq(2);
    expect(econ().count({cities: {}, all: false})).eq(1);
  });

  it('counts events played', () => {
    player.playedCards.push(new LargeConvoy());
    player2.playedCards.push(new ImportedHydrogen());

    expect(econ().count({eventsPlayed: true, all: true})).eq(2);
    expect(econ().count({eventsPlayed: true})).eq(1);
  });

  it('charges Business Empire its 6 M€', () => {
    const e = econ();
    const gens = Math.max(e.gensLeft, 9);
    // 6 M€ production, the Earth tag, minus the 6 M€ the card costs.
    const expected = e.productionChange('megacredits', 6, gens) + 1 - 6;

    expect(e.preludeValue(CardName.BUSINESS_EMPIRE)).closeTo(expected, 0.01);
  });

  it('gives energy production diminishing returns', () => {
    setTemperature(game, 8);
    game.generation = 10;
    const first = econ().production('energy');
    player.production.add(Resource.ENERGY, 20);
    const twentyFirst = econ().production('energy');

    expect(first).gt(2);
    expect(twentyFirst).lt(0.5);
  });

  it('values Advanced Alloys at game start', () => {
    const e = econ();

    expect(e.behavior(info(CardName.ADVANCED_ALLOYS).behavior)).gt(5);
  });

  it('drops the fair-price guess for cards it can read', () => {
    setTemperature(game, 8);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    const e = econ();

    expect(e.gensLeft).eq(0);
    expect(e.cardValue(info(CardName.UNDERGROUND_DETONATIONS))).lt(1);
    // Lessons are about the game before that.
    expect(e.lesson(CardName.UNDERGROUND_DETONATIONS)).eq(0);
  });

  it('lets the fair-price guess fade as the game ends', () => {
    setTemperature(game, 8);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    const card = info(CardName.OPTIMAL_AEROBRAKING);

    expect(econ().cardValue(card)).lt(1);
  });

  it('sees that Strip Mine needs energy production', () => {
    const stripMine = info(CardName.STRIP_MINE);

    expect(econ().requirements(stripMine).delay).gt(0);
    player.production.add(Resource.ENERGY, 2);
    expect(econ().requirements(stripMine).delay).eq(0);
  });

  it('values a production attack as a loss when only it can be hit', () => {
    player.production.add(Resource.HEAT, 2);
    const heatTrappers = info(CardName.HEAT_TRAPPERS);
    const alone = econ().behavior(heatTrappers.behavior, heatTrappers);
    player2.production.add(Resource.HEAT, 2);
    const withTarget = econ().behavior(heatTrappers.behavior, heatTrappers);

    expect(withTarget - alone).gt(5);
  });

  it('treats a generation it is advised to close as surely the last', () => {
    setTemperature(game, 6);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    player.megaCredits = 14;
    player.setTerraformRating(35);
    player2.setTerraformRating(25);
    const e = econ();

    expect(e.lastGeneration).is.true;
    expect(e.gensLeft).eq(0);
    expect(e.moneyWeight()).eq(0);
  });

  it('keeps some value in money when only the forecast says the game ends now', () => {
    setTemperature(game, 6);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    player.megaCredits = 14;
    player.setTerraformRating(25);
    player2.setTerraformRating(35);
    const e = econ();

    expect(e.lastGeneration).is.false;
    expect(e.lastGenerationChance).eq(DEFAULT_PARAMS.lastGenerationOdds);
    expect(e.moneyWeight()).gt(0.3);
  });

  it('prices a city by its best site', () => {
    setTemperature(game, 8);
    setOxygenLevel(game, 14);
    addOcean(player);
    const before = econ().city();
    const site = econ().bestSite('city');
    if (site === undefined) {
      throw new Error('No city site');
    }
    const neighbours = game.board.getAdjacentSpaces(game.board.getSpaceOrThrow(site.id));
    const free = neighbours.filter((s) => s.tile === undefined && game.board.getAvailableSpacesForGreenery(player2).includes(s));
    for (const s of free.slice(0, 2)) {
      game.addGreenery(player2, s);
    }

    expect(econ().city()).gt(before);
  });

  it('discounts a card by how long it waits for its requirement', () => {
    expect(econ().requirements(info(CardName.LAKE_MARINERIS)).delay).gt(2);
    expect(econ({waitDiscount: 0.8}).cardPotential(CardName.LAKE_MARINERIS)).lt(econ().cardPotential(CardName.LAKE_MARINERIS));
    expect(econ({waitDiscount: 0.8}).cardPotential(CardName.MINE)).eq(econ().cardPotential(CardName.MINE));
  });

  it('prices each use of an ocean action at its own generation, while oceans remain', () => {
    const aquifer = info(CardName.AQUIFER_PUMPING);

    expect(econ({actionCurve: 1}).cardValue(aquifer)).lt(econ({actionCurve: 0}).cardValue(aquifer));
  });

  it('gives an ocean action nothing once the oceans are full', () => {
    maxOutOceans(player);
    const aquifer = info(CardName.AQUIFER_PUMPING);
    const withoutAction = {...aquifer, actionBehavior: undefined};
    const e = econ({actionCurve: 1});

    expect(e.cardValue(aquifer)).eq(e.cardValue(withoutAction));
  });

  it('barely changes a free action that raises no track', () => {
    const dirigibles = info(CardName.DIRIGIBLES);
    const before = econ({actionCurve: 0}).cardValue(dirigibles);

    expect(econ({actionCurve: 1}).cardValue(dirigibles)).closeTo(before, before * 0.03);
  });

  it('expects Jovian tags at the Jovian pace', () => {
    const europa = info(CardName.WATER_IMPORT_FROM_EUROPA);

    expect(econ({tagPace: 1}).cardValue(europa)).lt(econ({tagPace: 0}).cardValue(europa));
  });

  it('caps the clock for the opening choices only', () => {
    expect(game.phase).eq(Phase.RESEARCH);
    expect(econ().gensLeft).gt(12);
    expect(econ({openingClock: 12}).gensLeft).lte(12);
    game.phase = Phase.ACTION;
    expect(econ({openingClock: 12}).gensLeft).eq(econ().gensLeft);
    expect(econ({openingClock: 12}).gensLeft).gt(12);
  });

  it('scales plants in stock and plant production with `plantWorth`', () => {
    const full = econ({plantWorth: 1});
    const cut = econ({plantWorth: 0.8});

    expect(full.unit('plants')).closeTo(cut.unit('plants') * 1.25, 1e-9);
    expect(full.productionChange('plants', 1)).closeTo(cut.productionChange('plants', 1) * 1.25, 1e-9);
  });
});
