import {Game} from '@/server/Game';
import {IGame} from '@/server/IGame';
import {SerializedGame} from '@/server/SerializedGame';
import {SerializedPlayer} from '@/server/SerializedPlayer';
import {SerializedDeck} from '@/server/cards/SerializedDeck';
import {ICard} from '@/server/cards/ICard';
import {SelectCard} from '@/server/inputs/SelectCard';
import {CardName} from '@/common/cards/CardName';
import {Phase} from '@/common/Phase';
import {PlayerId} from '@/common/Types';
import {Clock, Timer} from '@/common/Timer';
import {Random} from '@/common/utils/Random';

/* A clock stuck at one moment, so a simulation's timers leave the shared `Timer` state where it was. */
class FrozenClock extends Clock {
  constructor(private readonly at: number) {
    super();
  }

  public override now(): number {
    return this.at;
  }
}

/* One place in a list that holds a card some seat can't see. */
type Slot<N> = {readonly cards: Array<N>, readonly at: number};

/*
 * A frozen copy of a game, from which throwaway simulations are restored.
 *
 * A snapshot holds its own copy of the state, so nothing done to a simulation reaches the real game, and nothing
 * done to the real game reaches the snapshot.
 *
 * It can be taken whenever nobody is in the middle of a move: at the action menu, while drafting, while buying cards
 * and while choosing the opening.
 */
export class Snapshot {
  private constructor(private readonly json: string) {}

  /* The snapshot as text, to send to another thread. */
  public toString(): string {
    return this.json;
  }

  /* The snapshot that `toString` wrote. */
  public static parse(text: string): Snapshot {
    return new Snapshot(text);
  }

  /* Copies `game` as it stands. The game log is left out: no rule reads it. */
  public static of(game: IGame): Snapshot {
    const d: SerializedGame = {...game.serialize(), gameLog: []};
    if (Snapshot.isBuying(d)) {
      // The cards a player is offered are only in its prompt by now. Put them back where a restored game looks.
      game.players.forEach((player, i) => {
        const input = player.getWaitingFor();
        if (input instanceof SelectCard) {
          const offered: ReadonlyArray<ICard> = input.cards;
          d.players[i] = {...d.players[i], draftedCards: offered.map((c) => c.name)};
        }
      });
    }
    return new Snapshot(JSON.stringify(d));
  }

  /* The copied state, for tests and diagnostics. */
  public state(): SerializedGame {
    return JSON.parse(this.json);
  }

  /*
   * Copies this snapshot with everything `seat` cannot know dealt again at random.
   *
   * Opponents keep hands of the same sizes, refilled from the cards `seat` cannot see: the draw pile, the discard
   * pile, those hands, and what opponents were dealt or drafted out of its sight. An opponent who has already made
   * a choice that everyone makes at once gets to make it again, since `seat` can't have seen it. Every hidden pile is
   * shuffled and the game's random generator gets a fresh state. The hand of `seat`, and everything public, stay
   * exactly as they are.
   *
   * The same `random` gives the same copy whatever the hidden cards really are.
   *
   * With `depth`, the project deck keeps only that many cards at either end of its draw pile, and no discards. A
   * simulation too short to draw them all can't tell, and is restored much faster.
   */
  public rerandomised(seat: PlayerId, random: Random, depth?: number): Snapshot {
    const d = this.state();
    const others = d.players.filter((p) => p.id !== seat);
    if (Snapshot.isOpening(d)) {
      others.forEach((p) => Snapshot.reopen(p));
      Snapshot.redeal(d.projectDeck, others.flatMap((p) => Snapshot.slots(p.dealtProjectCards)), random);
      Snapshot.redeal(d.preludeDeck, others.flatMap((p) => Snapshot.slots(p.dealtPreludeCards)), random);
      Snapshot.redeal(d.ceoDeck, others.flatMap((p) => Snapshot.slots(p.dealtCeoCards)), random);
      Snapshot.redeal(d.corporationDeck, others.flatMap((p) => Snapshot.slots(p.dealtCorporationCards)), random);
    } else {
      if (d.phase === Phase.DRAFTING) {
        Snapshot.unpick(d, seat);
      }
      others.forEach((p) => Snapshot.forgetOpening(p));
      Snapshot.redeal(d.projectDeck, others.flatMap((p) => [...Snapshot.slots(p.cardsInHand), ...Snapshot.hiddenDraft(d, p)]), random);
      Snapshot.redeal(d.preludeDeck, others.flatMap((p) => Snapshot.slots(p.preludeCardsInHand)), random);
      Snapshot.redeal(d.ceoDeck, others.flatMap((p) => Snapshot.slots(p.ceoCardsInHand)), random);
      Snapshot.shuffle(d.corporationDeck.drawPile, random);
    }
    if (depth !== undefined && d.projectDeck.drawPile.length > 2 * depth) {
      d.projectDeck.drawPile = [...d.projectDeck.drawPile.slice(0, depth), ...d.projectDeck.drawPile.slice(-depth)];
      d.projectDeck.discardPile = [];
    }
    const events = d.turmoil?.globalEventDealer;
    if (events !== undefined) {
      Snapshot.shuffle('drawPile' in events ? events.drawPile : events.deck, random);
    }
    d.rng = {kind: 'sfc32', state: [Snapshot.word(random), Snapshot.word(random), Snapshot.word(random), Snapshot.word(random)]};
    return new Snapshot(JSON.stringify(d));
  }

  /*
   * Restores a simulation from this snapshot.
   *
   * The result is a game marked `simulation`, so it never saves or reaches the game cache. Its players' timers
   * run on a frozen clock, so playing it leaves the timer state every game shares unchanged.
   */
  public restore(): Game {
    const lastStopped = Timer.newInstance().serialize().lastStoppedAt;
    const d = this.state();
    const buying = Snapshot.isBuying(d);
    if (buying) {
      // A restored game without the draft would deal everyone new cards here.
      d.gameOptions.draftVariant = true;
    }
    const done = buying ? [...d.researchedPlayers] : [];
    const game = Game.deserialize(d, {simulation: true});
    const clock = new FrozenClock(lastStopped);
    for (const player of game.players) {
      player.timer = Timer.newInstance(clock);
    }
    for (const id of done) {
      // Everyone is asked again. Those who had bought their cards are offered none this time.
      game.getPlayerById(id).process({type: 'card', cards: []});
    }
    return game;
  }

  /* True while players choose their corporations and starting cards. */
  private static isOpening(d: SerializedGame): boolean {
    return d.phase === Phase.RESEARCH && d.generation === 1;
  }

  /* True while players buy cards at the start of a later generation. */
  private static isBuying(d: SerializedGame): boolean {
    return d.phase === Phase.RESEARCH && d.generation > 1;
  }

  /* Takes back a player's opening choice, if it has made one. */
  private static reopen(p: SerializedPlayer): void {
    p.pickedCorporationCard = undefined;
    p.preludeCardsInHand = [];
    p.ceoCardsInHand = [];
    p.cardsInHand = [];
  }

  /* Drops what a player was dealt at the start. No rule reads it after the opening. */
  private static forgetOpening(p: SerializedPlayer): void {
    p.dealtCorporationCards = [];
    p.dealtPreludeCards = [];
    p.dealtCeoCards = [];
    p.dealtProjectCards = [];
  }

  /* Takes back the picks opponents of `seat` have made in the draft round it is still choosing in. */
  private static unpick(d: SerializedGame, seat: PlayerId): void {
    const me = d.players.find((p) => p.id === seat);
    if (me?.needsToDraft !== true) {
      return;
    }
    for (const p of d.players) {
      if (p.id !== seat && p.needsToDraft === false) {
        p.draftHand.push(...p.draftedCards.splice(me.draftedCards.length));
        // The last card would be the one it picked.
        p.draftHand.sort();
        p.needsToDraft = true;
      }
    }
  }

  /*
   * The drafted cards of opponent `p` that nobody else has seen.
   *
   * With two players every card but the opponent's first pick has been through both seats: the hand it holds now is the
   * one it was passed, and what it took from the hand it passed is missing when that hand comes back.
   */
  private static hiddenDraft(d: SerializedGame, p: SerializedPlayer): Array<Slot<CardName>> {
    const all = [...Snapshot.slots(p.draftHand), ...Snapshot.slots(p.draftedCards)];
    if (d.players.length > 2 || d.gameOptions.draftVariant !== true) {
      return all;
    }
    if (d.phase === Phase.DRAFTING && d.draftRound === 1) {
      return all;
    }
    return Snapshot.slots(p.draftedCards).slice(0, 1);
  }

  private static slots<N>(cards: Array<N>): Array<Slot<N>> {
    return cards.map((_, at) => ({cards, at}));
  }

  /*
   * Pools `deck`'s draw and discard piles with the cards in `slots`, shuffles, and deals every slot and pile again.
   *
   * A seat is shown how big the discard pile is, never what is in it, so its cards are as unknown as the rest.
   */
  private static redeal<N extends string>(deck: SerializedDeck<N>, slots: ReadonlyArray<Slot<N>>, random: Random): void {
    // Cards a player was dealt and didn't keep are in the discard pile as well.
    const pool = [...new Set([...deck.drawPile, ...deck.discardPile, ...slots.map((s) => s.cards[s.at])])];
    Snapshot.shuffle(pool, random);
    for (const {cards, at} of slots) {
      const card = pool.pop();
      if (card !== undefined) {
        cards[at] = card;
      }
    }
    deck.discardPile = pool.splice(0, Math.min(deck.discardPile.length, Math.max(0, pool.length - deck.drawPile.length)));
    deck.drawPile = pool;
  }

  /* Puts `list` in a random order that doesn't depend on the order it was in. */
  private static shuffle<T>(list: Array<T>, random: Random): void {
    list.sort();
    for (let i = list.length - 1; i > 0; i--) {
      const j = random.nextInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
  }

  private static word(random: Random): number {
    return random.nextInt(4294967296);
  }
}
