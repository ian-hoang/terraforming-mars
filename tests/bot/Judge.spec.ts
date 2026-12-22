import {expect} from 'chai';
import {CardName} from '@/common/cards/CardName';
import {Judge} from '@/server/bot/judge';
import {Position} from '@/server/bot/position';
import {Simulator} from '@/server/bot/simulator';
import {BotView} from '@/server/bot/view';
import {newProjectCard} from '@/server/createCard';
import {IGame} from '@/server/IGame';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

describe('Judge', () => {
  let game: IGame;
  let player: TestPlayer;
  let opponent: TestPlayer;

  beforeEach(() => {
    [game, player, opponent] = testGame(2, {expansions: {corpera: true, prelude: true}});
  });

  function position(p: TestPlayer): Position {
    return Position.of(BotView.of(p), Judge.standard().prices);
  }

  function hold(p: TestPlayer, ...names: ReadonlyArray<CardName>): void {
    p.cardsInHand = names.map((name) => newProjectCard(name)).filter((c) => c !== undefined);
  }

  it('thinks both seats are equally well off when they are', () => {
    expect(Simulator.verdict(Judge.standard(), game, player.id).win).closeTo(0.5, 0.15);
  });

  it('would rather be ahead', () => {
    const before = Simulator.verdict(Judge.standard(), game, player.id);
    player.production.add('megacredits', 10);
    player.production.add('plants', 3);
    const after = Simulator.verdict(Judge.standard(), game, player.id);

    expect(after.margin).greaterThan(before.margin + 3);
    expect(after.win).greaterThan(before.win);
    expect(Simulator.verdict(Judge.standard(), game, opponent.id).margin).closeTo(-after.margin, 1e-3);
  });

  it('sees nothing of the opponent\'s hand but its size', () => {
    hold(opponent, CardName.ALGAE, CardName.BIRDS);
    const before = position(player);
    hold(opponent, CardName.EARTH_CATAPULT, CardName.DECOMPOSERS);

    expect(position(player).numbers).deep.eq(before.numbers);
    hold(opponent, CardName.EARTH_CATAPULT);
    expect(position(player).numbers).not.deep.eq(before.numbers);
  });

  it('sees the cards in its own hand that can still be played', () => {
    hold(player, CardName.ALGAE, CardName.ARCTIC_ALGAE);
    // Arctic Algae needs -12 °C or colder.
    (game as unknown as {temperature: number}).temperature = 0;

    expect(position(player).hand).deep.eq([CardName.ALGAE]);
  });

  it('refuses a kind of position it was not trained on', () => {
    const {names, numbers, mine, theirs, hand} = position(player);
    const strange = {names: ['something else', ...names.slice(1)], numbers, mine, theirs, hand};

    expect(() => Judge.standard().assess(strange)).to.throw('trained on another kind of position');
  });
});
