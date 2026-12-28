import {expect} from 'chai';
import {createBotGame, parseBotGameRequest} from '../../src/server/routes/ApiCreateBotGame';
import {BotDriver} from '../../src/server/bot/BotDriver';
import {Player} from '../../src/server/Player';
import {RouteError} from '../../src/server/routes/RouteError';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {Policy, SmartPolicy} from '@/server/bot/policy';
import {Lookahead} from '@/server/bot/search';
import {Simulator} from '@/server/bot/simulator';

/* A bot game played by the policy in both seats up to the bot's first turn that `lookahead` would search. */
function botTurnToSearch(lookahead: Lookahead): {game: IGame, bot: IPlayer} {
  const {game} = createBotGame(parseBotGameRequest({expansions: {prelude: true}}));
  const bot = game.players.find((p) => p.isBot)!;
  Simulator.playOut(game, new SmartPolicy(), (g) => g.activePlayer === bot && lookahead.applies(g, bot));
  expect(lookahead.applies(game, bot)).is.true;
  return {game, bot};
}

describe('BotDriver', () => {
  const defaultSearch = BotDriver.search;

  for (const run of [
    {env: {}, expected: true},
    {env: {BOT_SEARCH: '1'}, expected: true},
    {env: {BOT_SEARCH: 'true'}, expected: true},
    {env: {BOT_SEARCH: '0'}, expected: false},
    {env: {BOT_SEARCH: 'false'}, expected: false},
    {env: {BOT_SEARCH: 'FALSE'}, expected: false},
  ]) {
    it('reads the search switch ' + JSON.stringify(run), () => {
      expect(BotDriver.searchFromEnvironment(run.env) !== undefined).eq(run.expected);
    });
  }

  it('reads the time per decision', () => {
    expect(BotDriver.searchFromEnvironment({BOT_SEARCH_MS: '150'})?.options.budgetMs).eq(150);
    expect(BotDriver.searchFromEnvironment({})?.options.budgetMs).eq(2000);
  });

  it('normalizes play-vs-bot requests', () => {
    expect(parseBotGameRequest({})).deep.eq({
      name: 'You',
      expansions: {prelude: false, prelude2: false, venus: false, colonies: false, turmoil: false, promo: false},
      draft: false,
      board: 'random',
      firstPlayer: 'human',
    });
    expect(() => parseBotGameRequest({board: 'Pluto'})).to.throw(RouteError);
    expect(() => parseBotGameRequest('nope')).to.throw(RouteError);
  });

  it('remembers which seat is the bot across a save', () => {
    const {game} = createBotGame(parseBotGameRequest({}));
    const [human, bot] = game.players;
    expect(human.isBot).is.false;
    expect(bot.isBot).is.true;
    expect(Player.deserialize(bot.serialize()).isBot).is.true;
    expect(Player.deserialize(human.serialize()).isBot).is.false;
  });

  it('plays the bot\'s opening and then waits for the human', () => {
    const {game, human} = createBotGame(parseBotGameRequest({expansions: {prelude: true}}));
    const bot = game.players.find((p) => p.isBot)!;
    let moves = 0;
    while (BotDriver.playOne(game)) {
      moves++;
      expect(moves).lessThan(20);
    }
    expect(moves).greaterThan(0);
    expect(bot.getWaitingFor()).is.undefined;
    expect(human.getWaitingFor()).is.not.undefined;
    expect(BotDriver.nextBot(game)).is.undefined;
  });

  it('looks ahead when search is on', async () => {
    const lookahead = new Lookahead(new SmartPolicy(), {candidates: 2, worlds: 2, budgetMs: 5000, looks: [1]});
    const {game, bot} = botTurnToSearch(lookahead);
    const input = bot.getWaitingFor();
    BotDriver.search = lookahead;
    try {
      expect(await BotDriver.playOneSearching(game)).is.true;
    } finally {
      BotDriver.search = defaultSearch;
    }
    expect(lookahead.stats.searched).eq(1);
    expect(bot.getWaitingFor()).not.eq(input);
  });

  it('plays nothing when the game was replaced while the bot was thinking', async () => {
    const lookahead = new Lookahead(new SmartPolicy(), {candidates: 2, worlds: 1, budgetMs: 5000, looks: [1]});
    const {game, bot} = botTurnToSearch(lookahead);
    const input = bot.getWaitingFor();
    BotDriver.search = lookahead;
    try {
      expect(await BotDriver.playOneSearching(game, () => Promise.resolve(false))).is.true;
    } finally {
      BotDriver.search = defaultSearch;
    }
    expect(bot.getWaitingFor()).eq(input);
  });

  it('still moves when search fails', async () => {
    const broken: Policy = {
      name: 'broken',
      respond: () => {
        throw new Error('broken on purpose');
      },
    };
    const lookahead = new Lookahead(broken, {worlds: 2, budgetMs: 5000, looks: [1]});
    const {game, bot} = botTurnToSearch(lookahead);
    const input = bot.getWaitingFor();
    BotDriver.search = lookahead;
    const consoleError = console.error;
    console.error = () => {};
    try {
      expect(await BotDriver.playOneSearching(game)).is.true;
    } finally {
      BotDriver.search = defaultSearch;
      console.error = consoleError;
    }
    expect(lookahead.stats.errors).eq(1);
    expect(bot.getWaitingFor()).not.eq(input);
  });
});
