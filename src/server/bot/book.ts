import {CardName} from '@/common/cards/CardName';
import book from './book.json';

/* What a pick is worth, in M€, by card. */
type Worth = Readonly<Partial<Record<CardName, number>>>;

/* Corporations, each against the average corporation. */
const CORPORATIONS: Worth = book.corporations;

/* Preludes, each against the average prelude. */
const PRELUDES: Worth = book.preludes;

/* Project cards held from the start of the game, before the price of keeping them. */
const CARDS: Worth = book.cards;

/*
 * The opening book: what each opening pick turned out to be worth to the bot, in M€.
 *
 * Measured by bot/teach.ts over tens of thousands of two-player openings on Tharsis in which both seats took a random
 * corporation, random preludes and a random half of their opening cards, and played the first generation as the bot does.
 * The position judge then said how the two stood. What only the expansions have was measured in games with some of them,
 * played to the end to correct what the judge gets wrong about it.
 */
export class OpeningBook {
  /* The corporations in the book. */
  public static readonly corporations: ReadonlyArray<CardName> = Object.keys(CORPORATIONS) as Array<CardName>;

  /* The preludes in the book. */
  public static readonly preludes: ReadonlyArray<CardName> = Object.keys(PRELUDES) as Array<CardName>;

  /* Worth of a corporation against the average one in the book, or undefined when it isn't in the book. */
  public static corporation(name: CardName): number | undefined {
    return CORPORATIONS[name];
  }

  /* Worth of a prelude against the average one in the book, or undefined when it isn't in the book. */
  public static prelude(name: CardName): number | undefined {
    return PRELUDES[name];
  }

  /*
   * Worth of holding a project card from the start of the game, before the price of keeping it, or undefined when
   * it isn't in the book.
   */
  public static card(name: CardName): number | undefined {
    return CARDS[name];
  }
}
