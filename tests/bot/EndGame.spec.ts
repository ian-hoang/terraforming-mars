import {expect} from 'chai';
import {EndGame} from '../../src/server/bot/endgame';
import {Server} from '../../src/server/models/ServerModel';
import {Banker} from '../../src/server/awards/Banker';
import {Thermalist} from '@/server/awards/Thermalist';
import {Birds} from '../../src/server/cards/base/Birds';
import {Tardigrades} from '../../src/server/cards/base/Tardigrades';
import {IoMiningIndustries} from '../../src/server/cards/base/IoMiningIndustries';
import {ImmigrationShuttles} from '../../src/server/cards/base/ImmigrationShuttles';
import {SearchForLife} from '../../src/server/cards/base/SearchForLife';
import {Resource} from '../../src/common/Resource';
import {SpaceType} from '../../src/common/boards/SpaceType';
import {IGame} from '../../src/server/IGame';
import {SpaceId} from '@/common/Types';
import {TestPlayer} from '../TestPlayer';
import {testGame} from '../TestGame';
import {addCity, addGreenery, maxOutOceans, setOxygenLevel, setTemperature} from '../TestingUtils';

describe('EndGame', () => {
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [game, player, player2] = testGame(2);
  });

  function endGame(): EndGame {
    return new EndGame(Server.getPlayerModel(player));
  }

  /* Leaves one temperature step open, with oxygen and oceans done. */
  function oneStepLeft() {
    setTemperature(game, 6);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    // Ocean placement bonuses.
    player.plants = 0;
    player.megaCredits = 0;
  }

  it('scores a position exactly like the server', () => {
    const freeLand = (id: SpaceId) => game.board.getAdjacentSpaces(game.board.getSpaceOrThrow(id)).filter((s) => s.spaceType === SpaceType.LAND && s.tile === undefined);
    const site = game.board.getAvailableSpacesForCity(player).find((s) => freeLand(s.id).length >= 3);
    if (site === undefined) {
      throw new Error('no city site');
    }
    const city = addCity(player, site.id);
    const [a, b, c] = freeLand(city.id);
    addGreenery(player, a.id);
    addGreenery(player, b.id);
    addGreenery(player2, c.id);
    addCity(player2);
    game.fundAward(player, new Banker());
    player.production.add(Resource.MEGACREDITS, 3);
    const birds = new Birds();
    birds.resourceCount = 3;
    const searchForLife = new SearchForLife();
    searchForLife.resourceCount = 1;
    player.playedCards.push(birds, searchForLife, new IoMiningIndustries(), new ImmigrationShuttles());
    const tardigrades = new Tardigrades();
    tardigrades.resourceCount = 9;
    player2.playedCards.push(tardigrades);

    const model = endGame();
    for (const p of [player, player2]) {
      const truth = p.getVictoryPoints();
      expect(model.score(p.color)).deep.eq({
        color: p.color,
        terraformRating: truth.terraformRating,
        milestones: truth.milestones,
        awards: truth.awards,
        greenery: truth.greenery,
        city: truth.city,
        cards: truth.victoryPoints,
        total: truth.total,
      });
    }
    expect(model.score(player.color).awards).eq(5);
    expect(model.score(player.color).city).eq(3);
    expect(model.score(player.color).cards).eq(3 + 3 + 1 + 0);
    expect(model.score(player2.color).cards).eq(2);
  });

  it('uses heat and plants before money to finish', () => {
    setTemperature(game, 6);
    setOxygenLevel(game, 13);
    maxOutOceans(player);
    player.heat = 8;
    player.plants = 8;
    player.megaCredits = 0;

    expect(endGame().finish()).deep.eq({steps: 2, spent: 0, finishCost: 0, canFinish: true});
  });

  it('prices the rest of the tracks with standard projects', () => {
    setTemperature(game, 2);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    player.heat = 9;
    player.megaCredits = 20;

    // One step from heat, one asteroid, and 14 M€ short of the last one.
    expect(endGame().finish()).deep.eq({steps: 2, spent: 14, finishCost: 28, canFinish: false});
    expect(endGame().canEndAlone()).is.false;
  });

  it('follows the track bonuses: one greenery at 7% oxygen and -2 °C is three steps', () => {
    setTemperature(game, -2);
    setOxygenLevel(game, 7);
    maxOutOceans(player, 8);
    player.plants = 8;
    player.megaCredits = 0;

    const model = endGame();
    expect(model.finish().steps).eq(3);
    expect(model.stepsLeft()).eq(5 + 7 + 1);
  });

  it('counts the steps a raise completes, bonuses included', () => {
    setTemperature(game, -2);
    setOxygenLevel(game, 7);
    maxOutOceans(player, 8);

    expect(endGame().stepsFrom({oxygen: 1})).eq(3);
    expect(endGame().stepsFrom({temperature: 1})).eq(2);
  });

  it('can end alone only with enough on hand', () => {
    oneStepLeft();
    player.megaCredits = 13;
    expect(endGame().canEndAlone()).is.false;
    expect(endGame().canEndTogether()).is.false;

    player2.megaCredits = 14;
    expect(endGame().canEndAlone()).is.false;
    expect(endGame().canEndAlone(player2.color)).is.true;
    expect(endGame().canEndTogether()).is.true;

    player.megaCredits = 14;
    expect(endGame().canEndAlone()).is.true;
  });

  it('tells whether a move leaves enough to finish', () => {
    oneStepLeft();
    player.megaCredits = 20;

    expect(endGame().canFinishAfter({}, 6)).is.true;
    expect(endGame().canFinishAfter({}, 7)).is.false;
    expect(endGame().canFinishAfter({temperature: 1}, 20)).is.true;
  });

  it('a player who passed cannot finish', () => {
    oneStepLeft();
    player.megaCredits = 50;
    game.playerHasPassed(player);
    expect(endGame().canEndAlone()).is.false;
  });

  it('counts plants converted after the final production', () => {
    oneStepLeft();
    player.plants = 12;
    player.production.add(Resource.PLANTS, 4);
    player.megaCredits = 0;

    // One greenery now, one more after the final production: 2 VP, no oxygen left to raise.
    expect(endGame().lastGenerationGain()).eq(2);
  });

  it('closes when ahead and able', () => {
    oneStepLeft();
    player.megaCredits = 14;
    player.setTerraformRating(35);
    player2.setTerraformRating(25);

    const advice = endGame().closeAdvice();
    expect(advice.close).is.true;
    expect(advice.reason).eq('ahead');
    expect(advice.margin).eq(11);
    expect(endGame().isLastGeneration()).is.true;
    expect(endGame().generationsLeft()).eq(0);
  });

  it('does not close when behind', () => {
    oneStepLeft();
    player.megaCredits = 14;
    player.setTerraformRating(25);
    player2.setTerraformRating(35);

    const advice = endGame().closeAdvice();
    expect(advice.close).is.false;
    expect(advice.reason).eq('behind');
    expect(endGame().benefitsFromLongerGame()).is.false;
  });

  for (const run of [
    {megacredits: 14, heatSteps: 0, margin: 16}, // Pays for the step and stays first
    {megacredits: 0, heatSteps: 1, margin: 6}, // Has to spend the heat, and Thermalist goes to the opponent
  ] as const) {
    it('counts what spending heat does to Thermalist ' + JSON.stringify(run), () => {
      oneStepLeft();
      player.megaCredits = run.megacredits;
      player.heat = 8;
      player2.heat = 5;
      player.setTerraformRating(35);
      player2.setTerraformRating(25);
      game.fundAward(player, new Thermalist());

      expect(endGame().closingHeatSteps()).eq(run.heatSteps);
      expect(endGame().closingMargin()).eq(run.margin);
    });
  }

  it('plays on when a longer game pays more than the extra risk', () => {
    oneStepLeft();
    player.megaCredits = 14;
    player.setTerraformRating(35);
    player2.setTerraformRating(25);
    player.production.add(Resource.MEGACREDITS, 40);

    const advice = endGame().closeAdvice();
    expect(advice.reason).eq('playOn');
    expect(advice.playOnGain).to.be.greaterThan(0.4 * advice.margin);
    expect(endGame().benefitsFromLongerGame()).is.true;
  });

  it('safety valve: a hoarding leader ends a stalled game even with a thin lead', () => {
    oneStepLeft();
    player.megaCredits = 500;
    player2.megaCredits = 500;
    player.setTerraformRating(30);
    player2.setTerraformRating(30);
    // The opponent's hidden hand shrinks the margin I can count on.
    for (let i = 0; i < 7; i++) {
      player2.cardsInHand.push(new Birds());
    }
    game.generation = 11;
    const before = endGame().closeAdvice();
    expect(before.reason).eq('behind');
    expect(before.margin).to.be.within(0.5, 1.5);

    game.generation = 12;
    expect(endGame().closeAdvice()).to.include({close: true, reason: 'valve'});
  });

  it('hard stop: ends a game that has gone on far too long, even when behind', () => {
    oneStepLeft();
    player.megaCredits = 14;
    player.setTerraformRating(25);
    player2.setTerraformRating(35);
    game.generation = 19;
    expect(endGame().closeAdvice().reason).eq('behind');

    game.generation = 20;
    expect(endGame().closeAdvice()).to.include({close: true, reason: 'hardStop'});
  });

  it('expects several generations at the start of a game', () => {
    expect(endGame().generationsLeft()).to.be.greaterThan(4);
    expect(endGame().isLastGeneration()).is.false;
  });
});
