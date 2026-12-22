/*
 * Prints which cards the bot thinks go well together, as the position judge learned it from its own games.
 *
 *   npx tsx bot/synergies.ts "Earth Catapult"
 *   npx tsx bot/synergies.ts Ecoline --games 40
 *
 * For a card in play, it asks the judge how much better every other card in hand gets because of it: what the two add
 * together, less what each adds alone. Averaged over positions from the bot's own games, in VP.
 */
import {CardName} from '@/common/cards/CardName';
import {CardType} from '@/common/cards/CardType';
import {Phase} from '@/common/Phase';
import {IPlayer} from '@/server/IPlayer';
import {ICorporationCard} from '@/server/cards/corporation/ICorporationCard';
import {IProjectCard} from '@/server/cards/IProjectCard';
import {newCard} from '@/server/createCard';
import {CardInfo, cardInfo} from '@/server/bot/cards';
import {Judge} from '@/server/bot/judge';
import {SmartPolicy} from '@/server/bot/policy';
import {Position} from '@/server/bot/position';
import {Responder} from '@/server/bot/Responder';
import {BotView} from '@/server/bot/view';
import {Flags, newDeal} from './arena';
import {isScript} from './params';

/* What the judge expects `player` to finish ahead by, with these cards added to what it has in play and in hand. */
function margin(player: IPlayer, played: ReadonlyArray<CardInfo>, held: ReadonlyArray<CardInfo>): number {
  const tableau = played.map((info) => newCard(info.name) as IProjectCard | ICorporationCard);
  const hand = player.cardsInHand;
  player.playedCards.push(...tableau);
  player.cardsInHand = [...hand, ...held.map((info) => newCard(info.name) as IProjectCard)];
  try {
    return Judge.standard().assess(Position.of(BotView.of(player), Judge.standard().prices)).margin;
  } finally {
    player.cardsInHand = hand;
    tableau.forEach((card) => player.playedCards.remove(card));
  }
}

function main(): void {
  const name = process.argv[2] as CardName;
  const card = cardInfo(name);
  if (card === undefined) {
    throw new Error(`No card is called "${name}"`);
  }
  const flags = new Flags(process.argv.slice(3), ['games', 'seed', 'top']);
  const others = Judge.standard().cards.map((n) => cardInfo(n as CardName))
    .filter((info): info is CardInfo => info !== undefined && info.name !== card.name)
    .filter((info) => [CardType.EVENT, CardType.ACTIVE, CardType.AUTOMATED].includes(info.type));
  const policy = new SmartPolicy();
  const gains = new Map<CardName, {sum: number, count: number}>();
  const alone = {sum: 0, count: 0};
  for (let i = 0; i < flags.number('games', 20, (n) => n > 0); i++) {
    const {game, players} = newDeal([policy, policy], flags.number('seed', 1, (n) => n >= 0) + i, flags.gameOptions());
    let generation = 1;
    while (game.phase !== Phase.END) {
      for (const player of players.filter((p) => p.getWaitingFor() !== undefined && p.getWaitingFor()?.optional !== true)) {
        const has = (n: CardName) => player.playedCards.asArray().some((c) => c.name === n) || player.cardsInHand.some((c) => c.name === n);
        if (game.generation > generation && game.generation <= 6 && !has(card.name)) {
          generation = game.generation;
          const none = margin(player, [], []);
          const one = margin(player, [card], []);
          alone.sum += one - none;
          alone.count++;
          for (const other of others.filter(({name}, k) => (k + i) % 4 === generation % 4 && !has(name))) {
            const gain = margin(player, [card], [other]) - one - margin(player, [], [other]) + none;
            const total = gains.get(other.name) ?? {sum: 0, count: 0};
            gains.set(other.name, {sum: total.sum + gain, count: total.count + 1});
          }
        }
        if (player.getWaitingFor() !== undefined) {
          Responder.respond(player, policy);
        }
      }
    }
  }
  const ranked = [...gains].map(([other, g]) => ({other, gain: g.sum / g.count})).sort((a, b) => b.gain - a.gain);
  const top = flags.number('top', 15, (n) => n > 0);
  const line = (r: {other: CardName, gain: number}) => `  ${r.gain >= 0 ? '+' : ''}${r.gain.toFixed(2)}  ${r.other}`;
  console.log(`${card.name} in play is worth ${(alone.sum / Math.max(1, alone.count)).toFixed(1)} VP by itself. In hand with it, in VP:`);
  console.log(`Better:\n${ranked.slice(0, top).map(line).join('\n')}`);
  console.log(`Worse:\n${ranked.slice(-top).reverse().map(line).join('\n')}`);
}

if (isScript('synergies')) {
  main();
}
