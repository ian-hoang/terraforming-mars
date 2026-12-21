import {expect} from 'chai';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {IDatabase} from '@/server/database/IDatabase';
import {IGameLoader} from '@/server/database/IGameLoader';
import {Server} from '@/server/models/ServerModel';
import {SerializedGame} from '@/server/SerializedGame';
import {Phase} from '@/common/Phase';
import {InputResponse} from '@/common/inputs/InputResponse';
import {StrongRandom} from '@/common/utils/Random';
import {Policy, SmartPolicy} from '@/server/bot/policy';
import {Lookahead, Snapshot} from '@/server/bot/search';
import {OrOptions} from '@/server/inputs/OrOptions';
import {cast} from '@/common/utils/utils';
import {testGame} from '../TestGame';
import {restoreTestDatabase, restoreTestGameLoader, setTestDatabase, setTestGameLoader} from '../testing/setup';

const policy = new SmartPolicy();
// Small enough to keep the suite quick on a busy machine, big enough to compare candidates over two worlds.
const OPTIONS = {worlds: 2, budgetMs: 1e9, horizon: 0};

/* Plays a fresh game with the policy in both seats, up to the first decision the default search gate admits. */
function lateGame(): {game: IGame, bot: IPlayer} {
  const lookahead = new Lookahead(policy);
  const [game] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
  Lookahead.playOut(game, policy, (g) => lookahead.applies(g, g.activePlayer));
  expect(game.phase).eq(Phase.ACTION);
  return {game, bot: game.activePlayer};
}

function answersFor(bot: IPlayer): Array<InputResponse> {
  return policy.respond(Server.getPlayerModel(bot));
}

/* Who is ahead by how much at the end, in a form that differs whenever the endings differ. */
function ending(game: IGame): string {
  return JSON.stringify(game.players.map((p) => [p.getVictoryPoints().total, p.megaCredits, p.terraformRating, p.playedCards.length]));
}

/* A stand-in for `T` that records the name of every method called on it. */
function spy<T extends object>(calls: Array<string>): T {
  return new Proxy({}, {
    get: (_, name) => (...args: Array<unknown>) => {
      calls.push(String(name));
      return name === 'saveGameResults' ? undefined : Promise.resolve(args.length === 0 ? [] : undefined);
    },
  }) as T;
}

/* The state with everything the bot is not supposed to know blanked out. */
function publicPart(d: SerializedGame, botId: string): string {
  return JSON.stringify({
    ...d,
    rng: undefined,
    projectDeck: {drawPile: d.projectDeck.drawPile.length, discardPile: d.projectDeck.discardPile.length},
    preludeDeck: {drawPile: d.preludeDeck.drawPile.length, discardPile: d.preludeDeck.discardPile.length},
    ceoDeck: {drawPile: d.ceoDeck.drawPile.length, discardPile: d.ceoDeck.discardPile.length},
    corporationDeck: {...d.corporationDeck, drawPile: [...d.corporationDeck.drawPile].sort()},
    players: d.players.map((p) => p.id === botId ? p : {...p, cardsInHand: p.cardsInHand.length, preludeCardsInHand: p.preludeCardsInHand.length}),
  });
}

describe('Search', () => {
  afterEach(() => {
    restoreTestDatabase();
    restoreTestGameLoader();
  });

  it('never saves, records results or touches the game cache while simulating', () => {
    const {game, bot} = lateGame();
    const dbCalls: Array<string> = [];
    const loaderCalls: Array<string> = [];
    setTestDatabase(spy<IDatabase>(dbCalls));
    setTestGameLoader(spy<IGameLoader>(loaderCalls));

    // The spies see a real save.
    game.save();
    expect(loaderCalls).deep.eq(['saveGame']);
    loaderCalls.length = 0;

    const sim = Snapshot.of(game).restore();
    expect(sim.simulation).is.true;
    Lookahead.playOut(sim, policy);
    expect(sim.phase).eq(Phase.END);
    // Finished games are marked for eviction when restored. A finished simulation is not.
    Snapshot.of(sim).restore();

    new Lookahead(policy, OPTIONS).rank(game, bot, answersFor(bot));

    expect(dbCalls).is.empty;
    expect(loaderCalls).is.empty;
  });

  it('leaves the real game exactly as it was', () => {
    const {game, bot} = lateGame();
    const before = JSON.stringify(game.serialize());
    const input = bot.getWaitingFor();
    const lookahead = new Lookahead(policy, OPTIONS);

    lookahead.rank(game, bot, answersFor(bot));

    expect(lookahead.stats.searched).eq(1);
    expect(lookahead.stats.simulations).greaterThan(1);
    expect(JSON.stringify(game.serialize())).eq(before);
    expect(bot.getWaitingFor()).eq(input);
  });

  it('re-deals what the bot cannot see, and only that', () => {
    const {game, bot} = lateGame();
    const snapshot = Snapshot.of(game);
    const real = snapshot.state();
    const opponentOf = (d: SerializedGame) => d.players.find((p) => p.id !== bot.id);
    const realOpponent = opponentOf(real);
    expect(realOpponent).is.not.undefined;
    const random = StrongRandom.newInstance([1, 2, 3, 4]);
    const hands = new Set<string>();
    const unseen = (d: SerializedGame) => [...d.projectDeck.drawPile, ...d.projectDeck.discardPile, ...(opponentOf(d)?.cardsInHand ?? [])].sort();

    for (let i = 0; i < 5; i++) {
      const world = snapshot.rerandomised(bot.id, random).state();
      const opponent = opponentOf(world);
      expect(world.players.find((p) => p.id === bot.id)?.cardsInHand).deep.eq(real.players.find((p) => p.id === bot.id)?.cardsInHand);
      expect(opponent?.cardsInHand.length).eq(realOpponent?.cardsInHand.length);
      expect(unseen(world)).deep.eq(unseen(real));
      expect(world.projectDeck.drawPile).not.deep.eq(real.projectDeck.drawPile);
      expect(world.rng).not.deep.eq(real.rng);
      expect(publicPart(world, bot.id)).eq(publicPart(real, bot.id));
      hands.add(JSON.stringify(opponent?.cardsInHand));
    }
    // Five worlds share one opponent hand only if that hand is empty.
    expect(hands.size).eq(realOpponent?.cardsInHand.length === 0 ? 1 : 5);
  });

  it('a re-dealt world still offers the bot the same choice', () => {
    const {game, bot} = lateGame();
    const world = Snapshot.of(game).rerandomised(bot.id, StrongRandom.newInstance([5, 6, 7, 8])).restore();

    expect(JSON.stringify(Server.getPlayerModel(world.getPlayerById(bot.id)).waitingFor))
      .eq(JSON.stringify(Server.getPlayerModel(bot).waitingFor));
  });

  it('a copy taken at the action menu plays on exactly like the original', () => {
    const {game} = lateGame();
    const copy = Snapshot.of(game).restore();

    Lookahead.playOut(copy, policy);
    Lookahead.playOut(game, policy);

    expect(game.phase).eq(Phase.END);
    expect(ending(copy)).eq(ending(game));
  });

  it('searches only late action menus', () => {
    const lookahead = new Lookahead(policy);
    const [early, player] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
    expect(lookahead.applies(early, player)).is.false;

    const {game, bot} = lateGame();
    expect(lookahead.applies(game, bot)).is.true;
    const other = game.players.find((p) => p !== bot);
    expect(other !== undefined && lookahead.applies(game, other)).is.false;
    expect(new Lookahead(policy, {maxStepsLeft: -1, minGeneration: 99}).applies(game, bot)).is.false;
  });

  it('compares the policy\'s first answers and passing', () => {
    const {game, bot} = lateGame();
    const answers = answersFor(bot);
    const candidates = new Lookahead(policy, {candidates: 2}).candidates(bot, answers);

    const passIndex = cast(bot.getWaitingFor(), OrOptions).options.findIndex((o) => o.title === 'Pass for this generation');
    expect(passIndex).greaterThan(-1);
    expect(candidates.slice(0, 2)).deep.eq(answers.slice(0, 2));
    expect(candidates).deep.include({type: 'or', index: passIndex, response: {type: 'option'}});
    expect(game.phase).eq(Phase.ACTION);
  });

  it('only reorders the answers', () => {
    const {game, bot} = lateGame();
    const answers = answersFor(bot);
    const ranked = new Lookahead(policy, OPTIONS).rank(game, bot, answers);

    expect(ranked.map((a) => JSON.stringify(a)).sort()).deep.eq(answers.map((a) => JSON.stringify(a)).sort());
  });

  it('falls back to the policy\'s order when a simulation fails', () => {
    const {game, bot} = lateGame();
    const answers = answersFor(bot);
    const broken: Policy = {
      name: 'broken',
      respond: () => {
        throw new Error('broken on purpose');
      },
    };
    const lookahead = new Lookahead(broken, OPTIONS);
    const errors: Array<unknown> = [];
    const consoleError = console.error;
    console.error = (...args: Array<unknown>) => errors.push(args);
    try {
      expect(lookahead.rank(game, bot, answers)).deep.eq(answers);
      expect(lookahead.rank(game, bot, answers)).deep.eq(answers);
    } finally {
      console.error = consoleError;
    }
    expect(lookahead.stats.errors).eq(2);
    expect(errors).has.length(1);
  });

  it('lets the event loop run between simulations', async () => {
    const {game, bot} = lateGame();
    let ranOtherWork = false;
    setImmediate(() => {
      ranOtherWork = true;
    });

    await new Lookahead(policy, OPTIONS).rankAsync(game, bot, answersFor(bot));

    expect(ranOtherWork).is.true;
  });

  it('keeps to its time budget', () => {
    const {game, bot} = lateGame();
    // A clock that moves 50 ms on every reading, so the result does not depend on how fast the machine is. It is read
    // three times per simulation, which makes each one cost 150 ms.
    let time = 0;
    const lookahead = new Lookahead(policy, {worlds: 1000, budgetMs: 1000, horizon: 0}, () => time += 50);

    lookahead.rank(game, bot, answersFor(bot));

    expect(lookahead.stats.simulations).within(2, 7);
    expect(lookahead.stats.worstMs).at.most(1150);
  });

  it('stops at its simulation cap', () => {
    const {game, bot} = lateGame();
    const lookahead = new Lookahead(policy, {worlds: 1000, budgetMs: 1e9, maxSimulations: 5, horizon: 0});

    lookahead.rank(game, bot, answersFor(bot));

    expect(lookahead.stats.simulations).within(1, 5);
  });

  it('starts no simulation once the budget is spent', () => {
    const {game, bot} = lateGame();
    const answers = answersFor(bot);
    let time = 0;
    const lookahead = new Lookahead(policy, {budgetMs: 0}, () => time += 1);

    expect(lookahead.rank(game, bot, answers)).deep.eq(answers);
    expect(lookahead.stats.simulations).eq(0);
  });

  it('can stop simulations early and score them with the end-game model', () => {
    const {game, bot} = lateGame();
    const answers = answersFor(bot);
    const lookahead = new Lookahead(policy, {...OPTIONS, horizon: 0});

    const ranked = lookahead.rank(game, bot, answers);

    expect(lookahead.stats.simulations).greaterThan(1);
    expect(ranked.map((a) => JSON.stringify(a)).sort()).deep.eq(answers.map((a) => JSON.stringify(a)).sort());
    expect(Number.isFinite(Lookahead.estimate(game, bot.id))).is.true;
  });
});
