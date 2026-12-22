/*
 * What is printed on every card, as plain text, for players who can't see them.
 *
 *   npx tsx bot/cardText.ts
 *
 * Programs that play games make their cards without the artwork, and much of the rules text is lost with it. They get it
 * from this script instead, run in a process of its own (see `CardText.load`).
 */
import {execFileSync} from 'child_process';
import {CardType} from '@/common/cards/CardType';
import {ICardRenderItem, isICardRenderItem, ItemType} from '@/common/cards/render/Types';
import {ALL_MODULE_MANIFESTS} from '@/server/cards/AllManifests';
import {ICard} from '@/server/cards/ICard';
import {CardManifest} from '@/server/cards/ModuleManifest';
import {globalInitialize} from '@/server/globalInitialize';
import {isScript} from './params';

/* Shorter pieces of text on a card are ornaments, like the asterisk on a tile. */
const SHORTEST_RULE = 8;

/* Text that goes on in icons, like "Opponents may not remove your". */
const BREAKS_OFF = /\b(your|the|any|an?|of|to|with)$/i;

/* The printed text of cards, by name. */
export class CardText {
  constructor(private readonly texts: Readonly<Record<string, string>>) {}

  /* Everything printed on card `name`, or just its name when there is no such card. */
  public of(name: string): string {
    return this.texts[name] ?? name;
  }

  /* Fetches the text of every card from a process that still has it. */
  public static load(): CardText {
    const json = execFileSync(process.execPath, [...process.execArgv, __filename], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
    return new CardText(JSON.parse(json));
  }

  /* Reads the text off every card there is. Only works where cards are made with their artwork. */
  public static readAll(): Record<string, string> {
    const texts: Record<string, string> = {};
    for (const manifest of ALL_MODULE_MANIFESTS) {
      for (const deck of [manifest.projectCards, manifest.corporationCards, manifest.preludeCards, manifest.standardProjects]) {
        for (const factory of CardManifest.values(deck as CardManifest<ICard>)) {
          const card = new factory.Factory();
          if (card.type !== CardType.PROXY) {
            texts[card.name] = CardText.read(card);
          }
        }
      }
    }
    return texts;
  }

  /* Everything printed on `card`, in one line. */
  public static read(card: ICard): string {
    const {description, renderData} = card.metadata;
    const kind: string = card.type === CardType.ACTIVE ? 'blue card' : card.type;
    const about = [
      card.cost === undefined || card.type === CardType.PRELUDE || card.type === CardType.CORPORATION ? kind : `${kind}, ${card.cost} M€`,
      card.tags.length === 0 ? 'no tags' : card.tags.join(' + '),
    ];
    const rules = [
      typeof description === 'string' ? description : description?.text ?? '',
      ...CardText.rules(renderData as ItemType).filter((rule) => rule.length >= SHORTEST_RULE),
    ].map((rule) => rule.replace(/\s+/g, ' ').replace(/^\((.*)\)$/, '$1').trim()).filter((rule) => rule !== '');
    if (typeof card.victoryPoints === 'number') {
      rules.push(`${card.victoryPoints} VP.`);
    }
    return `${card.name} (${about.join('; ')}): ${rules.map((rule) => (/[.!)]$/.test(rule) ? rule : `${rule}.`)).join(' ')}`;
  }

  /* The pieces of text in a card's artwork, in reading order. One that breaks off is completed with the icons after it. */
  private static rules(artwork: ItemType): Array<string> {
    const rules: Array<string> = [];
    let open = false;
    for (const item of CardText.items(artwork)) {
      const text = typeof item === 'string' ? item : item.text;
      if (text !== undefined) {
        rules.push(text);
        open = BREAKS_OFF.test(text.trim());
      } else if (open && typeof item !== 'string') {
        rules[rules.length - 1] += ` ${(item.resource ?? item.tag ?? item.type).toLowerCase()}`;
      }
    }
    return rules;
  }

  /* The texts and icons in a card's artwork, in reading order. */
  private static items(artwork: ItemType): Array<string | ICardRenderItem> {
    if (artwork === undefined) {
      return [];
    }
    if (typeof artwork === 'string' || isICardRenderItem(artwork)) {
      return [artwork];
    }
    return 'rows' in artwork ? (artwork.rows as Array<Array<ItemType>>).flat().flatMap((item) => CardText.items(item)) : [];
  }
}

if (isScript('cardText')) {
  globalInitialize();
  process.stdout.write(JSON.stringify(CardText.readAll()));
}
