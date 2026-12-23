import {expect} from 'chai';
import {IGame} from '@/server/IGame';
import {SerializedGame} from '@/server/SerializedGame';
import {SerializedPlayer} from '@/server/SerializedPlayer';
import {CardName} from '@/common/cards/CardName';
import {Phase} from '@/common/Phase';
import {StrongRandom} from '@/common/utils/Random';
import {SmartPolicy} from '@/server/bot/policy';
import {Simulator} from '@/server/bot/simulator';
import {Snapshot} from '@/server/bot/snapshot';
import {Responder} from '@/server/bot/Responder';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

const policy = new SmartPolicy();

describe('Snapshot', () => {
  let game: IGame;
  let bot: TestPlayer;
  let human: TestPlayer;

  beforeEach(() => {
    [game, bot, human] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
  });

  /* The other seat's side of several worlds, each dealt again from what `bot` can see. */
  function worlds(count = 6): Array<{state: SerializedGame, theirs: SerializedPlayer}> {
    const snapshot = Snapshot.of(game);
    const random = StrongRandom.newInstance([1, 2, 3, 4]);
    return Array.from({length: count}, () => {
      const state = snapshot.rerandomised(bot.id, random).state();
      const theirs = state.players.find((p) => p.id === human.id);
      if (theirs === undefined) {
        throw new Error('no opponent');
      }
      return {state, theirs};
    });
  }

  /* How many different values there are. */
  function kinds(values: ReadonlyArray<unknown>): number {
    return new Set(values.map((v) => JSON.stringify(v))).size;
  }

  /* Every project card in the game, wherever it is. */
  function allCards(d: SerializedGame): Array<CardName> {
    const held = d.players.flatMap((p) => [...p.cardsInHand, ...p.draftHand, ...p.draftedCards, ...p.playedCards.map((c) => c.name)]);
    return [...d.projectDeck.drawPile, ...d.projectDeck.discardPile, ...held].sort();
  }

  function playUntil(until: (game: IGame) => boolean): void {
    Simulator.playOut(game, policy, until);
  }

  it('deals the opponent a new opening, even after it has chosen one', () => {
    Responder.respond(human, policy);
    expect(human.pickedCorporationCard).is.not.undefined;

    const dealt = worlds();

    expect(dealt.map((w) => w.theirs.pickedCorporationCard)).deep.eq(dealt.map(() => undefined));
    expect(dealt.map((w) => w.theirs.cardsInHand)).deep.eq(dealt.map(() => []));
    expect(kinds(dealt.map((w) => w.theirs.dealtProjectCards))).eq(dealt.length);
    expect(kinds(dealt.map((w) => w.theirs.dealtPreludeCards))).eq(dealt.length);
    for (const {state} of dealt) {
      const mine = state.players.find((p) => p.id === bot.id);
      expect(mine?.dealtProjectCards).deep.eq(bot.dealtProjectCards.map((c) => c.name));
      const everyone = state.players.flatMap((p) => p.dealtProjectCards);
      expect(new Set([...everyone, ...state.projectDeck.drawPile]).size).eq(everyone.length + state.projectDeck.drawPile.length);
    }
  });

  it('hides the hand the opponent drafts from first', () => {
    playUntil((g) => g.phase === Phase.DRAFTING && g.draftRound === 1);
    const real = Snapshot.of(game).state();

    const dealt = worlds();

    expect(kinds(dealt.map((w) => w.theirs.draftHand))).eq(dealt.length);
    for (const {state} of dealt) {
      expect(allCards(state)).deep.eq(allCards(real));
      expect(state.players.find((p) => p.id === bot.id)?.draftHand).deep.eq(bot.draftHand.map((c) => c.name));
    }
  });

  it('takes back a pick the opponent made while the bot was still choosing', () => {
    playUntil((g) => g.phase === Phase.DRAFTING && g.draftRound === 2);
    const passed = human.draftHand.map((c) => c.name);
    Responder.respond(human, policy);
    expect(human.draftedCards).has.length(2);

    for (const {theirs} of worlds()) {
      expect(theirs.needsToDraft).is.true;
      // The bot passed these cards itself, so it knows them.
      expect([...theirs.draftHand].sort()).deep.eq([...passed].sort());
      expect(theirs.draftedCards).has.length(1);
    }
  });

  it('knows every card the opponent drafted but the first', () => {
    playUntil((g) => g.phase === Phase.DRAFTING && g.draftRound === 3);
    const [, second] = human.draftedCards.map((c) => c.name);

    const dealt = worlds();

    expect(kinds(dealt.map((w) => w.theirs.draftedCards[0]))).greaterThan(1);
    expect(dealt.map((w) => w.theirs.draftedCards[1])).deep.eq(dealt.map(() => second));
  });

  it('has no trace of which card the opponent just drafted', () => {
    playUntil((g) => g.phase === Phase.DRAFTING && g.draftRound === 2);
    const snapshot = Snapshot.of(game);

    const dealt = human.draftHand.map((card) => {
      game = snapshot.restore();
      game.getPlayerById(human.id).process({type: 'card', cards: [card.name]});
      return worlds(1);
    });

    expect(dealt).has.length(3);
    expect(kinds(dealt)).eq(1);
  });

  for (const run of [
    {phase: Phase.DRAFTING, generation: 2},
    {phase: Phase.RESEARCH, generation: 2},
    {phase: Phase.ACTION, generation: 1},
    {phase: Phase.ACTION, generation: 2},
  ] as const) {
    it('deals the same worlds whatever the opponent holds ' + JSON.stringify(run), () => {
      playUntil((g) => g.phase === run.phase && g.generation === run.generation);
      const dealt = worlds();

      const {drawPile} = game.projectDeck;
      const held = human.cardsInHand.length;
      drawPile.push(...human.cardsInHand.splice(0));
      human.cardsInHand.push(...drawPile.splice(0, held));
      human.dealtProjectCards = drawPile.slice(0, 10);
      game.preludeDeck.drawPile.reverse();
      game.corporationDeck.drawPile.reverse();

      expect(held).is.greaterThan(0);
      expect(worlds()).deep.eq(dealt);
    });
  }

  for (const run of [
    {opponent: 'still choosing', done: false},
    {opponent: 'done', done: true},
  ] as const) {
    it(`copies a purchase with the opponent ${run.opponent}`, () => {
      playUntil((g) => g.phase === Phase.RESEARCH && g.generation > 1);
      if (run.done) {
        Responder.respond(human, policy);
      }
      const offered = JSON.stringify(bot.getWaitingFor()?.toModel(bot));
      const hand = human.cardsInHand.length;

      const world = Snapshot.of(game).rerandomised(bot.id, StrongRandom.newInstance([1, 2, 3, 4])).restore();
      const copy = world.getPlayerById(bot.id);
      const opponent = world.getPlayerById(human.id);

      expect(JSON.stringify(copy.getWaitingFor()?.toModel(copy))).eq(offered);
      expect(opponent.cardsInHand).has.length(hand);
      expect(opponent.getWaitingFor() === undefined).eq(run.done);
      // The copy goes on to the action phase once everyone has bought.
      Simulator.playOut(world, policy, (g) => g.phase === Phase.ACTION);
      expect(world.phase).eq(Phase.ACTION);
    });
  }

  it('plays the same near future with a short deck as with a full one', () => {
    playUntil((g) => g.phase === Phase.ACTION && g.generation === 2);
    const snapshot = Snapshot.of(game);
    const next = (depth?: number) => {
      const world = snapshot.rerandomised(bot.id, StrongRandom.newInstance([5, 6, 7, 8]), depth).restore();
      Simulator.playOut(world, policy, (g) => g.generation > 2);
      return JSON.stringify(world.players.map((p) => [p.megaCredits, p.terraformRating, p.cardsInHand.map((c) => c.name), p.draftHand.map((c) => c.name)]));
    };

    expect(next(30)).eq(next());
  });
});
