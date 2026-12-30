import {expect} from 'chai';
import {SmartPolicy} from '@/server/bot/policy';
import {mentionsWord} from '@/server/bot/text';
import {Server} from '@/server/models/ServerModel';
import {IGame} from '@/server/IGame';
import {PlayerInput} from '@/server/PlayerInput';
import {OrOptions} from '@/server/inputs/OrOptions';
import {SelectCard} from '@/server/inputs/SelectCard';
import {SelectOption} from '@/server/inputs/SelectOption';
import {SelectProjectCardToPlay} from '@/server/inputs/SelectProjectCardToPlay';
import {SelectAmount} from '@/server/inputs/SelectAmount';
import {SpaceType} from '@/common/boards/SpaceType';
import {Resource} from '@/common/Resource';
import {CardName} from '@/common/cards/CardName';
import {Phase} from '@/common/Phase';
import {cast} from '@/common/utils/utils';
import {InputResponse} from '@/common/inputs/InputResponse';
import {RegolithEaters} from '@/server/cards/base/RegolithEaters';
import {Predators} from '@/server/cards/base/Predators';
import {Birds} from '@/server/cards/base/Birds';
import {Fish} from '@/server/cards/base/Fish';
import {HeatTrappers} from '@/server/cards/base/HeatTrappers';
import {LargeConvoy} from '@/server/cards/base/LargeConvoy';
import {EnergyMarket} from '@/server/cards/promo/EnergyMarket';
import {ArcticAlgae} from '@/server/cards/base/ArcticAlgae';
import {ColonizerTrainingCamp} from '@/server/cards/base/ColonizerTrainingCamp';
import {Research} from '@/server/cards/base/Research';
import {PharmacyUnion} from '@/server/cards/promo/PharmacyUnion';
import {Thermalist} from '@/server/awards/Thermalist';
import {Mayor} from '@/server/milestones/Mayor';
import {MAX_TEMPERATURE} from '@/common/constants';
import {Turmoil} from '@/server/turmoil/Turmoil';
import {PartyName} from '@/common/turmoil/PartyName';
import {Luna} from '@/server/colonies/Luna';
import {Ceres} from '@/server/colonies/Ceres';
import {ColonyName} from '@/common/colonies/ColonyName';
import {BoardOfDirectors} from '@/server/cards/prelude2/BoardOfDirectors';
import {HugeAsteroid} from '@/server/cards/prelude/HugeAsteroid';
import {GreatAquifer} from '@/server/cards/prelude/GreatAquifer';
import {IPreludeCard} from '@/server/cards/prelude/IPreludeCard';
import {Asteroid} from '@/server/cards/base/Asteroid';
import {GHGImportFromVenus} from '@/server/cards/venusNext/GHGImportFromVenus';
import {VenusMagnetizer} from '@/server/cards/venusNext/VenusMagnetizer';
import {CarbonNanosystems} from '@/server/cards/promo/CarbonNanosystems';
import {newCard} from '@/server/createCard';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';
import {addCity, addGreenery, addOcean, maxOutOceans, runAllActions, setOxygenLevel, setRulingParty, setTemperature, setVenusScaleLevel} from '../TestingUtils';

describe('SmartPolicy', () => {
  let policy: SmartPolicy;
  let game: IGame;
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    policy = new SmartPolicy();
    [game, player, player2] = testGame(2);
  });

  /* The bot's answers when `input` is what it's waiting for. */
  function answers(input: PlayerInput): Array<InputResponse> {
    player.setWaitingFor(input);
    return policy.respond(Server.getPlayerModel(player));
  }

  function menu() {
    player.takeAction();
    return policy.explain(Server.getPlayerModel(player));
  }

  /* Plays the bot's top move until it would pass. Returns the labels of the moves it made. */
  function playUntilPass(limit = 20): Array<string> {
    const made: Array<string> = [];
    for (let i = 0; i < limit; i++) {
      const [top] = menu();
      if (top === undefined || top.label === 'pass') {
        break;
      }
      player.process(top.response);
      runAllActions(game);
      made.push(top.label);
    }
    return made;
  }

  /* Oxygen and oceans done, and `steps` temperature steps to go. */
  function temperatureLeft(steps: number) {
    setTemperature(game, MAX_TEMPERATURE - 2 * steps);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    player.megaCredits = 0;
    player.plants = 0;
  }

  /* Puts `count` of the opponent's greeneries around a free hex in the middle of the land. */
  function surroundWithGreeneries(count: number) {
    const board = game.board;
    const hub = board.spaces.find((s) => {
      const adjacent = board.getAdjacentSpaces(s);
      return s.spaceType === SpaceType.LAND && s.tile === undefined && adjacent.length === 6 &&
        adjacent.every((a) => a.spaceType === SpaceType.LAND && a.tile === undefined);
    });
    if (hub === undefined) {
      throw new Error('No free hex surrounded by land');
    }
    for (const a of board.getAdjacentSpaces(hub).slice(0, count)) {
      addGreenery(player2, a.id);
    }
  }

  it('buys a city where five greeneries already stand', () => {
    setTemperature(game, 8);
    setOxygenLevel(game, 14);
    maxOutOceans(player);
    surroundWithGreeneries(5);
    player.megaCredits = 30;

    const labels = menu().map((m) => m.label);
    const city = labels.indexOf(`play ${CardName.CITY_STANDARD_PROJECT}`);

    expect(city).gte(0);
    expect(city).lt(labels.indexOf(`play ${CardName.GREENERY_STANDARD_PROJECT}`));
    expect(city).lt(labels.indexOf('pass'));
  });

  it('buys a greenery that sets off the 8% oxygen and 0 C bonuses rather than pass', () => {
    setOxygenLevel(game, 7);
    setTemperature(game, -2);
    for (let i = 0; i < 5; i++) {
      addOcean(player);
    }
    game.generation = 8;
    player.megaCredits = 37;

    const labels = menu().map((m) => m.label);
    const greenery = labels.indexOf(`play ${CardName.GREENERY_STANDARD_PROJECT}`);

    expect(greenery).gte(0);
    expect(greenery).lt(labels.indexOf('pass'));
  });

  it('converts Regolith Eaters microbes while oxygen is open', () => {
    const card = new RegolithEaters();
    player.playedCards.push(card);
    card.resourceCount = 2;
    setOxygenLevel(game, 5);
    card.action(player);
    runAllActions(game);
    const input = cast(player.popWaitingFor(), OrOptions);
    const convert = input.options.findIndex((o) => o.title === 'Remove 2 microbes to raise oxygen level 1 step');

    const [answer] = answers(input);

    expect(answer).deep.eq({type: 'or', index: convert, response: {type: 'option'}});
  });

  it('adds Large Convoy animals to a VP card instead of taking plants late in the game', () => {
    const birds = new Birds();
    player.playedCards.push(birds);
    setTemperature(game, 6);
    setOxygenLevel(game, 13);
    maxOutOceans(player, 8);
    const input = cast(new LargeConvoy().play(player), OrOptions);
    const animals = input.options.findIndex((o) => o.title !== 'Gain 5 plants');

    const [answer] = answers(input);

    expect(answer).deep.include({type: 'or', index: animals});
  });

  it('takes the Predators animal from the opponent, not from itself', () => {
    const predators = new Predators();
    const birds = new Birds();
    const fish = new Fish();
    player.playedCards.push(predators, birds);
    player2.playedCards.push(fish);
    birds.resourceCount = 2;
    fish.resourceCount = 2;
    predators.action(player);
    runAllActions(game);
    const input = cast(player.popWaitingFor(), SelectCard);

    const [answer] = answers(input);

    expect(answer).deep.eq({type: 'card', cards: [CardName.FISH]});
  });

  it('does not play a production attack that can only hit itself', () => {
    player.production.add(Resource.HEAT, 2);
    player.megaCredits = 20;
    player.cardsInHand.push(new HeatTrappers());

    const moves = menu();
    const pass = moves.findIndex((m) => m.label === 'pass');
    const play = moves.findIndex((m) => m.label === `play ${CardName.HEAT_TRAPPERS}`);

    expect(play).gt(pass);
  });

  it('buys a little energy from Energy Market, not as much as the bank allows', () => {
    const card = new EnergyMarket();
    player.playedCards.push(card);
    player.megaCredits = 40;
    const input = cast(card.action(player), SelectAmount);

    const [answer] = answers(input);

    expect(answer).deep.eq({type: 'amount', amount: 1});
  });

  it('answers a turn where the only move is selling patents', () => {
    player.cardsInHand.push(new HeatTrappers(), new Fish());
    const sell = new SelectCard('Sell patents', 'Sell', player.cardsInHand, {min: 1, max: 2});
    const input = new OrOptions(sell).setTitle('Take your next action');

    const result = answers(input);

    expect(result).is.not.empty;
    expect(() => player.process(result[0])).does.not.throw();
  });

  it('never undoes', () => {
    const input = new OrOptions(new SelectOption('Undo last action'), new SelectOption('Pass for this generation')).setTitle('Take your next action');

    const result = answers(input);

    expect(result.map((r) => r.type === 'or' ? r.index : -1)).does.not.include(0);
  });

  it('ends the game when ahead and able: the finishing steps fill the tracks this generation', () => {
    temperatureLeft(8);
    player.megaCredits = 115;
    player.setTerraformRating(40);
    player2.setTerraformRating(25);

    playUntilPass();

    expect(game.getTemperature()).eq(MAX_TEMPERATURE);
  });

  it('when closing, places a contested city first when the money to finish stays', () => {
    temperatureLeft(3);
    surroundWithGreeneries(5);
    player.megaCredits = 42 + 25 + 5;
    player.setTerraformRating(34);
    player2.setTerraformRating(20);

    const made = playUntilPass();

    expect(made[0]).eq(`play ${CardName.CITY_STANDARD_PROJECT}`);
    expect(game.getTemperature()).eq(MAX_TEMPERATURE);
  });

  it('when closing, buys the last steps before a city it could not also afford', () => {
    temperatureLeft(3);
    surroundWithGreeneries(5);
    player.megaCredits = 42 + 5;
    player.setTerraformRating(34);
    player2.setTerraformRating(20);

    expect(menu()[0].label).eq(`play ${CardName.ASTEROID_STANDARD_PROJECT}`);
  });

  it('when closing, pays for the last steps rather than lose Thermalist over the heat', () => {
    temperatureLeft(2);
    player.heat = 16;
    player2.heat = 10;
    player.megaCredits = 28;
    player.setTerraformRating(34);
    player2.setTerraformRating(20);
    game.fundAward(player2, new Thermalist());

    playUntilPass();

    expect(game.getTemperature()).eq(MAX_TEMPERATURE);
    expect(player.heat).eq(16);
  });

  it('turns plants into a greenery before last-generation purchases', () => {
    temperatureLeft(0);
    player.plants = 8;
    player.megaCredits = 11;
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new Research());

    const labels = menu().map((m) => m.label);

    expect(labels.indexOf('plants -> greenery')).lt(labels.indexOf(`play ${CardName.RESEARCH}`));
  });

  it('does not make the last step when that ends a game it is losing', () => {
    temperatureLeft(1);
    player.megaCredits = 20;
    player.setTerraformRating(25);
    player2.setTerraformRating(35);

    const labels = menu().map((m) => m.label);

    expect(labels.indexOf(`play ${CardName.ASTEROID_STANDARD_PROJECT}`)).gt(labels.indexOf('pass'));
  });

  it('sells dead cards in the last generation to afford a milestone', () => {
    temperatureLeft(0);
    for (let i = 0; i < 3; i++) {
      addCity(player);
    }
    player.megaCredits = 6;
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new ArcticAlgae(), new ColonizerTrainingCamp());

    const [sell] = menu();
    expect(sell.label).eq('sell 2 cards');
    player.process(sell.response);
    runAllActions(game);

    expect(menu()[0].label).eq('milestone: Mayor');
  });

  it('does not fund Thermalist on heat it will spend on the temperature', () => {
    game.generation = 3;
    player.heat = 20;
    player.megaCredits = 30;

    const labels = menu().map((m) => m.label);

    expect(labels.indexOf('award: Thermalist')).gt(labels.indexOf('pass'));
  });

  it('keeps the heat that wins a funded Thermalist when the game is about to end', () => {
    temperatureLeft(2);
    player.heat = 10;
    player2.heat = 5;
    player2.megaCredits = 100;
    player.setTerraformRating(25);
    player2.setTerraformRating(35);
    game.fundAward(player2, new Thermalist());

    const labels = menu().map((m) => m.label);

    expect(labels.indexOf('heat -> temperature')).gt(labels.indexOf('pass'));
  });

  it('claims a milestone before a more valuable move when the opponent can claim one too', () => {
    setOxygenLevel(game, 7);
    setTemperature(game, -2);
    for (let i = 0; i < 5; i++) {
      addOcean(player2);
    }
    game.generation = 8;
    for (let i = 0; i < 3; i++) {
      addCity(player);
    }
    player2.setTerraformRating(35);
    player.plants = 8;
    player.megaCredits = 20;

    const moves = menu();
    const claim = moves.find((m) => m.label === 'milestone: Mayor');
    const greenery = moves.find((m) => m.label === 'plants -> greenery');

    expect(greenery?.value).gt(claim?.value ?? Infinity);
    expect(moves[0]).eq(claim);
  });

  it('chooses the move that completes a milestone when one step short', () => {
    game.generation = 5;
    addCity(player);
    addCity(player);
    addCity(player2);
    addCity(player2);
    player.megaCredits = 40;
    const mayorOpen = menu().find((m) => m.label === `play ${CardName.CITY_STANDARD_PROJECT}`)?.value ?? -Infinity;
    game.claimMilestone(player2, new Mayor());
    const mayorTaken = menu().find((m) => m.label === `play ${CardName.CITY_STANDARD_PROJECT}`)?.value ?? -Infinity;

    expect(mayorOpen - mayorTaken).gt(10);
    expect(mayorOpen).gt(0);
  });

  it('does not play science cards it cannot pay the Reds for when Pharmacy Union turns them into TR', () => {
    [game, player, player2] = testGame(2, {expansions: {turmoil: true}});
    const union = new PharmacyUnion();
    player.playedCards.push(union);
    union.resourceCount = 2;
    setRulingParty(game, PartyName.REDS);
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new Research());

    player.megaCredits = 14;
    expect(menu().map((m) => m.label)).not.includes(`play ${CardName.RESEARCH}`);

    player.megaCredits = 17;
    expect(menu().map((m) => m.label)).includes(`play ${CardName.RESEARCH}`);
  });

  it('sends the free delegate where it makes the bot chairman, not to the first party listed', () => {
    [game, player, player2] = testGame(2, {expansions: {turmoil: true}});
    const turmoil = Turmoil.getTurmoil(game);
    for (const party of turmoil.parties) {
      party.delegates.clear();
      party.partyLeader = undefined;
    }
    turmoil.dominantParty = turmoil.getPartyByName(PartyName.GREENS);
    turmoil.sendDelegateToParty('NEUTRAL', PartyName.GREENS, game);
    turmoil.sendDelegateToParty(player, PartyName.UNITY, game);
    game.playerHasPassed(player2);

    expect(menu()[0].label).eq(`delegate: ${PartyName.UNITY}`);
  });

  it('trades with the colony that pays the most, not the one with the highest track', () => {
    [game, player, player2] = testGame(2, {expansions: {colonies: true}});
    const luna = new Luna();
    const ceres = new Ceres();
    game.colonies = [ceres, luna];
    luna.trackPosition = 4;
    ceres.trackPosition = 5;
    ceres.colonies = [player2.id, player2.id];
    player.energy = 3;

    expect(menu()[0].label).eq(`trade: ${ColonyName.LUNA} (Pay 3 energy)`);
  });

  it('matches player colours as whole words', () => {
    expect(mentionsWord('Predators', 'red')).is.false;
    expect(mentionsWord('Remove 3 plants from red', 'red')).is.true;
  });

  /* The Board of Directors prompt to pay 12 M€ for `prelude`, drawn off the top of the prelude deck. */
  function boardOfDirectorsPrompt(prelude: IPreludeCard): SelectCard<IPreludeCard> {
    const board = new BoardOfDirectors();
    board.resourceCount = 3;
    player.playedCards.push(board);
    game.preludeDeck.drawPile.push(prelude);
    return cast(board.action(player), SelectCard<IPreludeCard>);
  }

  it('declines a Board of Directors prelude it cannot pay for in full', () => {
    [game, player, player2] = testGame(2, {expansions: {prelude: true, prelude2: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    player.megaCredits = 23;

    // 12 M€ for the action, 9 M€ to the Reds for 3 temperature steps, then 5 M€ for Huge Asteroid itself.
    const prompt = boardOfDirectorsPrompt(new HugeAsteroid());
    expect(answers(prompt)).deep.eq([{type: 'card', cards: []}]);

    player.popWaitingFor();
    player.megaCredits = 26;
    expect(answers(prompt)[0]).deep.eq({type: 'card', cards: [CardName.HUGE_ASTEROID]});
  });

  it('buys a good Board of Directors prelude early in the game when it can pay', () => {
    [game, player, player2] = testGame(2, {expansions: {prelude: true, prelude2: true}});
    player.megaCredits = 40;

    expect(answers(boardOfDirectorsPrompt(new GreatAquifer()))).deep.eq([
      {type: 'card', cards: [CardName.GREAT_AQUIFER]},
      {type: 'card', cards: []},
    ]);
  });

  it('pays a space card with one more titanium to keep the Reds tax in M€', () => {
    [game, player, player2] = testGame(2, {expansions: {turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new Asteroid());
    player.titanium = 5;
    player.megaCredits = 4;
    const tr = player.terraformRating;

    const play = menu().find((m) => m.label === `play ${CardName.ASTEROID}`)!;
    player.process(play.response);
    runAllActions(game);

    expect(player.terraformRating).eq(tr + 1);
    expect(player.megaCredits).eq(1);
  });

  it('still answers a play prompt outside the menu when it cannot keep the Reds tax', () => {
    [game, player, player2] = testGame(2, {expansions: {turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    const asteroid = new Asteroid();
    player.cardsInHand.length = 0;
    player.cardsInHand.push(asteroid);
    player.megaCredits = 15;

    expect(answers(new SelectProjectCardToPlay(player, [asteroid]))).has.length(1);
  });

  it('counts the Venus TR bonus in the Reds tax', () => {
    [game, player, player2] = testGame(2, {expansions: {venus: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    setVenusScaleLevel(game, 14);
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new GHGImportFromVenus());
    player.megaCredits = 29;
    player.takeAction();
    const plays = () => policy.explain(Server.getPlayerModel(player)).map((m) => m.label);

    // The menu stays as the game built it; only the bot's view of its money changes.
    player.megaCredits = 28;
    expect(plays()).not.includes(`play ${CardName.GHG_IMPORT_FROM_VENUS}`);

    player.megaCredits = 29;
    expect(plays()).includes(`play ${CardName.GHG_IMPORT_FROM_VENUS}`);
  });

  it('pays a space card with graphene', () => {
    [game, player, player2] = testGame(2, {expansions: {promo: true}});
    const nanosystems = new CarbonNanosystems();
    nanosystems.resourceCount = 3;
    player.playedCards.push(nanosystems);
    player.cardsInHand.length = 0;
    player.cardsInHand.push(new Asteroid());
    player.megaCredits = 5;

    const play = menu().find((m) => m.label === `play ${CardName.ASTEROID}`)!;
    expect(JSON.stringify(play.response)).contains('"graphene":3');
    player.process(play.response);
    runAllActions(game);

    expect(player.playedCards.has(CardName.ASTEROID)).is.true;
    expect(nanosystems.resourceCount).eq(0);
  });

  for (const run of [
    {corporation: CardName.KUIPER_COOPERATIVE, resources: 10, megaCredits: 4, project: CardName.ASTEROID_STANDARD_PROJECT, expected: '"kuiperAsteroids":10'},
    {corporation: CardName.SPIRE, resources: 3, megaCredits: 5, project: CardName.POWER_PLANT_STANDARD_PROJECT, expected: '"spireScience":3'},
  ] as const) {
    it('pays for a standard project with the resources on its corporation ' + JSON.stringify(run), () => {
      [game, player, player2] = testGame(2, {expansions: {prelude2: true, promo: true}});
      const corporation = newCard(run.corporation);
      corporation.resourceCount = run.resources;
      player.playedCards.push(corporation);
      player.megaCredits = run.megaCredits;

      const play = menu().find((m) => m.label === `play ${run.project}`)!;
      expect(JSON.stringify(play.response)).contains(run.expected);
      player.process(play.response);
      runAllActions(game);

      expect(corporation.resourceCount).eq(0);
      expect(player.megaCredits).eq(0);
    });
  }

  it('does not offer a card it has just played when the game repeats a stale menu', () => {
    player.cardsInHand.length = 0;
    const research = new Research();
    player.cardsInHand.push(research);
    player.megaCredits = 30;
    player.takeAction();
    const plays = () => policy.explain(Server.getPlayerModel(player)).map((m) => m.label);
    expect(plays()).includes(`play ${CardName.RESEARCH}`);

    player.cardsInHand.length = 0;
    player.playedCards.push(research);
    expect(plays()).not.includes(`play ${CardName.RESEARCH}`);
  });

  it('leaves out a raise whose Reds tax it cannot pay when another raise is on offer', () => {
    [game, player, player2] = testGame(2, {expansions: {venus: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    setVenusScaleLevel(game, 14);
    const prompt = () => new OrOptions(new SelectOption('Raise temperature 2 steps'), new SelectOption('Raise Venus 2 steps'))
      .setTitle('Choose global parameter to raise');

    // Venus 14 -> 18 passes the TR bonus at 16: 3 TR, 9 M€.
    player.megaCredits = 7;
    expect(answers(prompt()).map((a) => a.type === 'or' ? a.index : -1)).deep.eq([0]);

    player.popWaitingFor();
    player.megaCredits = 9;
    expect(answers(prompt()).map((a) => a.type === 'or' ? a.index : -1)).to.have.members([0, 1]);
  });

  it('does not use a card action whose raise it cannot pay the Reds for', () => {
    [game, player, player2] = testGame(2, {expansions: {venus: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    setVenusScaleLevel(game, 14);
    player.playedCards.push(new VenusMagnetizer());
    player.production.add(Resource.ENERGY, 1);
    const label = `action: ${CardName.VENUS_MAGNETIZER}`;

    // Venus 14 -> 16 passes the TR bonus: 2 TR, 6 M€. The game offers the action either way.
    player.megaCredits = 5;
    expect(menu().map((m) => m.label)).not.includes(label);

    player.megaCredits = 6;
    expect(menu().map((m) => m.label)).includes(label);
  });

  it('does not hold the Reds tax against a World Government raise, which gives no TR', () => {
    [game, player, player2] = testGame(2, {expansions: {venus: true, turmoil: true}});
    setRulingParty(game, PartyName.REDS);
    player.megaCredits = 0;
    const prompt = () => new OrOptions(new SelectOption('Increase temperature'), new SelectOption('Increase Venus scale'), new SelectOption('Do nothing'))
      .setTitle('Select action for World Government Terraforming');

    expect(answers(prompt()).map((a) => a.type === 'or' ? a.index : -1)).deep.eq([2]);

    player.popWaitingFor();
    game.phase = Phase.SOLAR;
    expect(answers(prompt()).map((a) => a.type === 'or' ? a.index : -1)).to.have.members([0, 1, 2]);
  });

  it('only takes nothing when it cannot afford any cards', () => {
    expect(answers(new SelectCard('You cannot afford any cards', 'Ok', [new Birds(), new Fish()], {min: 0, max: 0, played: false}))).deep.eq([
      {type: 'card', cards: []},
    ]);
  });

  it('falls back to taking nothing on an optional pick', () => {
    expect(answers(new SelectCard('Select a card', 'Select', [new Birds()], {min: 0, max: 1}))).deep.eq([
      {type: 'card', cards: [CardName.BIRDS]},
      {type: 'card', cards: []},
    ]);
  });
});
