/*
 * Answers to the game in words, for players who type instead of click: "play Asteroid", "fund Banker" or "35".
 */
import {CardName} from '@/common/cards/CardName';
import {ColorWithNeutral} from '@/common/Color';
import {InputResponse} from '@/common/inputs/InputResponse';
import {Payment} from '@/common/inputs/Payment';
import {SPENDABLE_RESOURCES} from '@/common/inputs/Spendable';
import {CardModel} from '@/common/models/CardModel';
import {OrOptionsModel, PlayerInputModel, SelectCardModel, SelectProjectCardToPlayModel} from '@/common/models/PlayerInputModel';
import {PlayerViewModel} from '@/common/models/PlayerModel';
import {Units} from '@/common/Units';
import {buildPayment, PayWith, payWithFor} from '@/server/bot/payment';
import {titleText} from '@/server/bot/text';

/* Text that isn't an answer. The message says why, and what would be one. */
export class AnswerError extends Error {}

/* What to type for the options of the action menu, by their titles. */
const WORDS: ReadonlyArray<{title: RegExp, word: string}> = [
  {title: /^Play project card$/, word: 'play'},
  {title: /^Standard projects$/, word: 'project'},
  {title: /^Perform an action from a played card$/, word: 'action'},
  {title: /^Take first action of /, word: 'first'},
  {title: /^Claim a milestone$/, word: 'claim'},
  {title: /^Fund an award/, word: 'fund'},
  {title: /^Convert \d+ heat into temperature$/, word: 'heat'},
  {title: /^Convert \d+ plants into greenery$/, word: 'greenery'},
  {title: /^Sell patents$/, word: 'sell'},
  {title: /^End Turn$/, word: 'end'},
  {title: /^Pass for this generation$/, word: 'pass'},
];

const UNITS = Object.keys(Units.EMPTY) as ReadonlyArray<keyof Units>;

/* A card's name as people know it, without the suffix that tells it from another card of that name. */
export function printedName(name: string): string {
  return name.replace(/:SP$/, '');
}

/* Reads and writes answers to one seat's prompts. */
export class Answers {
  constructor(private readonly view: PlayerViewModel) {}

  /* What to type for each option of `input`: its word if it has one to itself, or else its number, from 1. */
  public static labels(input: OrOptionsModel): ReadonlyArray<string> {
    const words = input.options.map((option) => WORDS.find(({title}) => title.test(titleText(option.title)))?.word);
    return words.map((word, i) => (word !== undefined && words.indexOf(word) === words.lastIndexOf(word) ? word : String(i + 1)));
  }

  /*
   * Takes apart what a player sent: answers with ; between them, and after a # a note that goes on to the end of the line.
   *
   * `missed` is what looks like more answers inside a note.
   */
  public static split(text: string): {answers: ReadonlyArray<string>, note: string, missed: ReadonlyArray<string>} {
    const answers: Array<string> = [];
    const notes: Array<string> = [];
    const missed: Array<string> = [];
    for (const line of text.split('\n')) {
      const [typed, ...rest] = line.split('#');
      const note = rest.join('#').trim();
      answers.push(...typed.split(';'));
      notes.push(note);
      missed.push(...note.split(';').slice(1).map((part) => part.trim()).filter((part) => WORDS.some(({word}) => word === part.split(' ')[0])));
    }
    return {
      answers: answers.map((answer) => answer.trim()).filter((answer) => answer !== ''),
      note: notes.filter((note) => note !== '').join(' '),
      missed,
    };
  }

  /* What the player calls the owner of `color`. */
  public who(color: ColorWithNeutral): string {
    if (color === this.view.color) {
      return 'You';
    }
    return color.toLowerCase() === 'neutral' ? 'Neutral' : 'Bot';
  }

  /* Finds out what `text` means as an answer to `input`. Throws an `AnswerError` when it means nothing. */
  public read(text: string, input: PlayerInputModel): InputResponse {
    const typed = text.trim();
    switch (input.type) {
    case 'or':
      return this.readOption(typed, input);
    case 'and':
    case 'initialCards': {
      const parts = typed.split('|');
      if (parts.length !== input.options.length) {
        const titles = input.options.map((option) => titleText(option.title)).join(' | ');
        throw new AnswerError(`This takes ${input.options.length} answers with | between them: ${titles}`);
      }
      return {type: input.type, responses: input.options.map((option, i) => this.read(parts[i], option))};
    }
    case 'option':
      if (typed !== '') {
        throw new AnswerError(`"${titleText(input.title)}" takes nothing more, but you added "${typed}"`);
      }
      return {type: 'option'};
    case 'card':
      return {type: 'card', cards: this.readCards(typed, input)};
    case 'projectCard':
      return this.readPlay(typed, input);
    case 'space': {
      const id = typed.padStart(2, '0');
      const spaceId = input.spaces.find((space) => space === id);
      if (spaceId === undefined) {
        throw new AnswerError(`"${typed}" is not one of the spaces on offer: ${input.spaces.join(', ')}`);
      }
      return {type: 'space', spaceId};
    }
    case 'player':
      return {type: 'player', player: this.find(typed, input.players, (color) => this.who(color))};
    case 'delegate':
      return {type: 'delegate', player: this.find(typed, input.players, (color) => this.who(color))};
    case 'amount': {
      const amount = Number(typed);
      if (typed === '' || !Number.isInteger(amount) || amount < input.min || amount > input.max) {
        throw new AnswerError(`This takes a number from ${input.min} to ${input.max}, not "${typed}"`);
      }
      return {type: 'amount', amount};
    }
    case 'payment':
      return {type: 'payment', payment: this.readPayment(typed.replace(/^pay\b/i, ''), input.amount, {
        steel: input.paymentOptions.steel,
        titanium: input.paymentOptions.titanium,
        heat: input.paymentOptions.heat,
      })};
    case 'colony':
      return {type: 'colony', colonyName: this.find(typed, input.coloniesModel, (colony) => colony.name).name};
    case 'party':
      return {type: 'party', partyName: this.find(typed, input.parties, (party) => party)};
    case 'globalEvent':
      return {type: 'globalEvent', globalEventName: this.find(typed, input.globalEventNames, (name) => name)};
    case 'resource':
      return {type: 'resource', resource: this.find(typed, input.include, (unit) => unit)};
    case 'resources':
    case 'productionToLose':
      return {type: input.type, units: {...Units.EMPTY, ...Answers.quantities(typed, UNITS)}};
    default:
      throw new AnswerError(`There is no way to type an answer to this (${input.type})`);
    }
  }

  /* Writes `answer` the way a player would type it. `read` makes the same answer of it. */
  public write(answer: InputResponse, input: PlayerInputModel): string {
    switch (answer.type) {
    case 'or': {
      const option = input.type === 'or' ? input.options[answer.index] : undefined;
      if (input.type !== 'or' || option === undefined) {
        break;
      }
      return `${Answers.labels(input)[answer.index]} ${this.write(answer.response, option)}`.trim();
    }
    case 'and':
    case 'initialCards': {
      const options = input.type === 'and' || input.type === 'initialCards' ? input.options : [];
      return answer.responses.map((response, i) => this.write(response, options[i])).join(' | ');
    }
    case 'option':
      return '';
    case 'card':
      return answer.cards.length === 0 ? 'none' : answer.cards.map(printedName).join(', ');
    case 'projectCard':
      return `${printedName(answer.card)} pay ${Answers.listed(answer.payment)}`;
    case 'payment':
      return `pay ${Answers.listed(answer.payment)}`;
    case 'space':
      return answer.spaceId;
    case 'player':
    case 'delegate':
      return this.who(answer.player);
    case 'amount':
      return String(answer.amount);
    case 'colony':
      return answer.colonyName;
    case 'party':
      return answer.partyName;
    case 'globalEvent':
      return answer.globalEventName;
    case 'resource':
      return answer.resource;
    case 'resources':
    case 'productionToLose':
      return Answers.listed(answer.units);
    default:
      break;
    }
    throw new Error(`There is no way to type a ${answer.type} answer to a ${input.type} prompt`);
  }

  /* The payment the game would be given for `card` when the player doesn't say how to pay. Undefined when it's too dear. */
  public automatic(card: CardModel, input: SelectProjectCardToPlayModel): Payment | undefined {
    return buildPayment(card.calculatedCost ?? 0, payWithFor(card, input), this.view.thisPlayer);
  }

  /* The amounts in `counts` that aren't 0, like "2 titanium 8 mc". */
  public static listed(counts: Partial<Record<string, number>>): string {
    const listed = Object.entries(counts).filter(([, n]) => n !== 0).map(([unit, n]) => `${n} ${unit === 'megacredits' ? 'mc' : unit}`);
    return listed.length === 0 ? '0 mc' : listed.join(' ');
  }

  private readOption(typed: string, input: OrOptionsModel): InputResponse {
    const [first = '', ...rest] = typed.replace(/^(\d+)[:.)]/, '$1 ').split(/\s+/);
    const labels = Answers.labels(input);
    let index = labels.indexOf(first.toLowerCase());
    if (index < 0 && /^\d+$/.test(first)) {
      index = Number(first) - 1;
    }
    if (index >= 0 && index < input.options.length) {
      return {type: 'or', index, response: this.read(rest.join(' '), input.options[index])};
    }
    const titles = input.options.map((option) => titleText(option.title));
    index = titles.findIndex((title) => typed !== '' && Answers.plain(title) === Answers.plain(typed));
    if (index < 0) {
      throw new AnswerError(`"${typed}" is not one of the options: ${titles.map((title, i) => (labels[i] === String(i + 1) ? `${labels[i]} (${title})` : labels[i])).join(', ')}`);
    }
    return {type: 'or', index, response: this.read('', input.options[index])};
  }

  private readCards(typed: string, input: SelectCardModel): Array<CardName> {
    const names = /^(none|nothing|)$/i.test(typed) ? [] : typed.replace(/^(play|buy|keep) /i, '').split(',');
    const enabled = input.cards.filter((card) => card.isDisabled !== true);
    const cards = names.map((name) => this.find(name, enabled, (card) => printedName(card.name)).name);
    if (cards.length < input.min || cards.length > input.max) {
      const count = input.min === input.max ? `exactly ${input.min}` : `${input.min} to ${input.max}`;
      throw new AnswerError(`"${titleText(input.title)}" takes ${count} card(s), with commas between them, not ${cards.length}`);
    }
    if (new Set(cards).size < cards.length) {
      throw new AnswerError('Name every card only once');
    }
    return cards;
  }

  private readPlay(typed: string, input: SelectProjectCardToPlayModel): InputResponse {
    const [name, pay] = typed.split(/\bpay\b/i);
    const open = input.cards.filter((c) => c.isDisabled !== true);
    if (open.length === 0) {
      throw new AnswerError(`There is nothing you can choose for "${titleText(input.title)}" right now`);
    }
    const card = this.find(name, open, (c) => printedName(c.name));
    return {type: 'projectCard', card: card.name, payment: this.readPayment(pay ?? '', card.calculatedCost ?? 0, payWithFor(card, input))};
  }

  /* The payment in `typed`, or the usual one for `cost` when it's empty. The game checks whether it's enough. */
  private readPayment(typed: string, cost: number, payWith: PayWith): Payment {
    if (!/^\s*(auto)?\s*$/i.test(typed)) {
      return {...Payment.EMPTY, ...Answers.quantities(typed, SPENDABLE_RESOURCES)};
    }
    const payment = buildPayment(cost, payWith, this.view.thisPlayer);
    if (payment === undefined) {
      throw new AnswerError(`You can't pay ${cost} M€`);
    }
    return payment;
  }

  /* Reads amounts like "2 titanium 8 mc". Units may be shortened to two letters. */
  private static quantities<T extends string>(typed: string, units: ReadonlyArray<T>): Partial<Record<T, number>> {
    const result: Partial<Record<T, number>> = {};
    const words = typed.toLowerCase().replace(/(\d)(?=[^\d\s])/g, '$1 ').split(/[\s,+]+/).filter((word) => word !== '' && word !== 'and');
    for (let i = 0; i < words.length; i += 2) {
      const amount = Number(words[i]);
      const name = /^(mc|m€|€)$/.test(words[i + 1] ?? '') ? 'megacredits' : words[i + 1] ?? '';
      const unit = units.find((u) => name.length >= 2 && u.toLowerCase().startsWith(name));
      if (!Number.isInteger(amount) || amount < 0 || unit === undefined) {
        throw new AnswerError(`"${typed.trim()}" is not a list of amounts like "2 titanium 8 mc"`);
      }
      result[unit] = (result[unit] ?? 0) + amount;
    }
    return result;
  }

  /* The one of `items` that goes by the name `typed`, or the only one whose name starts with it or has it in it. */
  private find<T>(typed: string, items: ReadonlyArray<T>, nameOf: (item: T) => string): T {
    const wanted = Answers.plain(typed);
    const tests: ReadonlyArray<(name: string) => boolean> = [
      (name) => name === wanted,
      (name) => name.startsWith(wanted),
      (name) => name.includes(wanted),
    ];
    if (wanted !== '') {
      for (const test of tests) {
        const found = items.filter((item) => test(Answers.plain(nameOf(item))));
        if (found.length === 1) {
          return found[0];
        }
        if (found.length > 1) {
          throw new AnswerError(`"${typed.trim()}" could be any of: ${found.map(nameOf).join(', ')}`);
        }
      }
    }
    throw new AnswerError(`${wanted === '' ? 'Say which one' : `"${typed.trim()}" is not one of them`}: ${items.map(nameOf).join(', ')}`);
  }

  /* `name` without capitals, accents and punctuation. */
  private static plain(name: string): string {
    return name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9 -]+/g, '').replace(/[ -]+/g, ' ').trim();
  }
}
