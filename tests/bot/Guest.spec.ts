import {expect} from 'chai';
import {IGame} from '@/server/IGame';
import {IPlayer} from '@/server/IPlayer';
import {Server} from '@/server/models/ServerModel';
import {SmartPolicy} from '@/server/bot/policy';
import {BotView} from '@/server/bot/view';
import {SelectCard} from '@/server/inputs/SelectCard';
import {SelectProjectCardToPlay} from '@/server/inputs/SelectProjectCardToPlay';
import {Asteroid} from '@/server/cards/base/Asteroid';
import {AsteroidMining} from '@/server/cards/base/AsteroidMining';
import {Birds} from '@/server/cards/base/Birds';
import {CardName} from '@/common/cards/CardName';
import {InputResponse} from '@/common/inputs/InputResponse';
import {Payment} from '@/common/inputs/Payment';
import {OrOptionsModel, PlayerInputModel} from '@/common/models/PlayerInputModel';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {Phase} from '@/common/Phase';
import {AnswerError, Answers} from '../../bot/answers';
import {CardText} from '../../bot/cardText';
import {Narrator} from '../../bot/narrator';
import {testGame} from '../TestGame';
import {TestPlayer} from '../TestPlayer';

const policy = new SmartPolicy();
const texts = new CardText(CardText.readAll());

function waitingFor(player: IPlayer): PlayerInputModel {
  const input = Server.getPlayerModel(player).waitingFor;
  if (input === undefined) {
    throw new Error(`${player.name} has nothing to decide`);
  }
  return input;
}

/* Plays `game` to its end with the policy in both seats. `visit` sees every answer before it is given. */
function playThrough(game: IGame, visit: (player: IPlayer, view: PlayerViewModel, answer: InputResponse) => void): void {
  while (game.phase !== Phase.END) {
    for (const player of game.players) {
      const input = player.getWaitingFor();
      if (input !== undefined && input.optional !== true) {
        const view = BotView.of(player);
        const answer = policy.respond(view)[0];
        visit(player, view, answer);
        player.process(answer);
      }
    }
  }
}

/* An action menu with nothing in it but `titles`. */
function menu(...titles: Array<string>): OrOptionsModel {
  return {
    type: 'or',
    title: 'Take your first action',
    buttonLabel: '',
    options: titles.map((title) => ({type: 'option', title, buttonLabel: ''})),
  };
}

describe('Guest', () => {
  let player: TestPlayer;
  let player2: TestPlayer;

  beforeEach(() => {
    [, player, player2] = testGame(2);
  });

  it('has words for every answer in a whole game', () => {
    const [game] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
    playThrough(game, (_, view, answer) => {
      const answers = new Answers(view);
      const input = view.waitingFor;
      if (input !== undefined) {
        expect(answers.read(answers.write(answer, input), input), JSON.stringify(input.title)).deep.eq(answer);
      }
    });
  }).timeout(20000);

  it('never tells a seat what the other one holds', () => {
    const [game, first, second] = testGame(2, {skipInitialCardSelection: false, expansions: {corpera: true, prelude: true}, draftVariant: true});
    const narrator = new Narrator(first, texts);
    // Everything the first seat has come across: what it was offered, what it held, and what was played or shown to all.
    const met = new Set<string>();
    playThrough(game, (player, view) => {
      if (player !== first) {
        return;
      }
      JSON.stringify(view).match(/"name":"[^"]+"/g)?.forEach((name) => met.add(name.slice(8, -1)));
      const told = `${narrator.news()}\n${narrator.prompt()}\n${narrator.state()}`;
      for (const card of second.cardsInHand.filter((card) => !met.has(card.name))) {
        expect(told, `${card.name} in generation ${game.generation}`).does.not.include(`${card.name} (`);
      }
    });
  }).timeout(20000);

  it('tells the text of a card only once', () => {
    const narrator = new Narrator(player, texts);
    player.cardsInHand = [new Birds()];
    player.setWaitingFor(new SelectCard('Pick a card', 'Pick', [new Asteroid(), new AsteroidMining()]));

    const first = narrator.prompt();
    expect(first).includes('Birds (blue card, 10 M€; animal): ');
    expect(first).includes('Remove up to 3 plants from any player.');
    expect(narrator.prompt()).does.not.include('Remove up to 3 plants');
    expect(narrator.lookUp('asteroid')).includes('Remove up to 3 plants from any player.');
  });

  it('tells how things stand when that changes, or when asked again', () => {
    const narrator = new Narrator(player, texts);
    player.setWaitingFor(new SelectCard('Pick a card', 'Pick', [new Asteroid(), new Birds()]));

    expect(narrator.prompt()).includes('You: TR 20, 0 M€ (+0)');
    expect(narrator.prompt()).does.not.include('You: TR');
    expect(narrator.prompt(true)).includes('You: TR 20, 0 M€ (+0)');
    player.megaCredits = 7;
    expect(narrator.prompt()).includes('You: TR 20, 7 M€ (+0)');
  });

  it('pays with titanium first unless told otherwise', () => {
    player.megaCredits = 20;
    player.titanium = 2;
    player.cardsInHand = [new Asteroid()];
    player.setWaitingFor(new SelectProjectCardToPlay(player));
    const answers = new Answers(Server.getPlayerModel(player));
    const play = (payment: Partial<Payment>) => ({type: 'projectCard', card: CardName.ASTEROID, payment: Payment.of(payment)});

    expect(answers.read('asteroid', waitingFor(player))).deep.eq(play({titanium: 2, megacredits: 8}));
    expect(answers.read('Asteroid pay 11 mc 1 ti', waitingFor(player))).deep.eq(play({titanium: 1, megacredits: 11}));
    expect(answers.read('Asteroid pay 14mc', waitingFor(player))).deep.eq(play({megacredits: 14}));
  });

  it('takes the words of the action menu, its numbers, and names', () => {
    const answers = new Answers(Server.getPlayerModel(player));
    const input = menu('Pass for this generation', 'End Turn', 'Remove 3 plants from Bot');
    const option = (index: number) => ({type: 'or', index, response: {type: 'option'}});

    expect(answers.read('pass', input)).deep.eq(option(0));
    expect(answers.read('END', input)).deep.eq(option(1));
    expect(answers.read('3', input)).deep.eq(option(2));
    expect(answers.read('3:', input)).deep.eq(option(2));
    expect(answers.read('remove 3 plants from bot', input)).deep.eq(option(2));
  });

  for (const run of [
    {typed: 'Bird', expected: undefined},
    {typed: 'play birds', expected: undefined},
    {typed: '', expected: /takes exactly 1 card\(s\), with commas between them, not 0$/},
    {typed: 'Comet', expected: /^"Comet" is not one of them: Asteroid, Asteroid Mining, Birds$/},
    {typed: 'aster', expected: /^"aster" could be any of: Asteroid, Asteroid Mining$/},
    {typed: 'Birds, Asteroid', expected: /takes exactly 1 card\(s\), with commas between them, not 2$/},
  ] as const) {
    it('explains what is wrong with a choice of cards ' + JSON.stringify(run.typed), () => {
      player.setWaitingFor(new SelectCard('Pick a card', 'Pick', [new Asteroid(), new AsteroidMining(), new Birds()]));
      const answers = new Answers(Server.getPlayerModel(player));
      const read = () => answers.read(run.typed, waitingFor(player));
      if (run.expected === undefined) {
        expect(read()).deep.eq({type: 'card', cards: [CardName.BIRDS]});
      } else {
        expect(read).to.throw(AnswerError, run.expected);
      }
    });
  }

  it('takes apart answers and notes', () => {
    expect(Answers.split('play Mine; end # cheap steel; bot has none')).deep.eq({answers: ['play Mine', 'end'], note: 'cheap steel; bot has none', missed: []});
    expect(Answers.split('40 # blocks the bot; play Fish')).deep.eq({answers: ['40'], note: 'blocks the bot; play Fish', missed: ['play Fish']});
    expect(Answers.split('40 # blocks the bot\nplay Fish')).deep.eq({answers: ['40', 'play Fish'], note: 'blocks the bot', missed: []});
    expect(Answers.split('')).deep.eq({answers: [], note: '', missed: []});
  });

  it('calls the players You and Bot', () => {
    const answers = new Answers(Server.getPlayerModel(player));
    expect(answers.who(player.color)).eq('You');
    expect(answers.who(player2.color)).eq('Bot');
  });
});
