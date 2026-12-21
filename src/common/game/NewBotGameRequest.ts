import {GameId, PlayerId} from '../Types';

/** Expansions the play-vs-bot screen offers. Corporate Era is always on. */
export const BOT_GAME_EXPANSIONS = ['prelude', 'prelude2', 'venus', 'colonies', 'turmoil', 'promo'] as const;
export type BotGameExpansion = typeof BOT_GAME_EXPANSIONS[number];

export const BOT_GAME_BOARDS = ['Tharsis', 'Hellas', 'Elysium', 'random'] as const;
export type BotGameBoard = typeof BOT_GAME_BOARDS[number];

export const BOT_GAME_FIRST_PLAYERS = ['human', 'bot', 'random'] as const;
export type BotGameFirstPlayer = typeof BOT_GAME_FIRST_PLAYERS[number];

/** What the play-vs-bot screen sends to create a 2-player game against the server's bot. */
export type NewBotGameRequest = {
  name: string;
  expansions: Partial<Record<BotGameExpansion, boolean>>;
  draft: boolean;
  board: BotGameBoard;
  firstPlayer: BotGameFirstPlayer;
};

export type NewBotGameResponse = {
  gameId: GameId;
  /** The human's seat. */
  playerId: PlayerId;
};
