import {IPlayer} from '@/server/IPlayer';
import {Server} from '@/server/models/ServerModel';
import {InputResponse} from '@/common/inputs/InputResponse';
import {Policy} from './policy';
import {titleText} from './text';

/* Most rejected answers to one input before the bot gives up on it. */
const MAX_REJECTIONS = 20;

/**
 * Answers a player's pending input from a policy, recovering when the game rejects an answer.
 *
 * A rejected answer can leave the game changed, so after every rejection the policy answers again from the player's
 * fresh view. No answer is tried twice for one input.
 */
export class Responder {
  /**
   * Gives `player` the first answer the game accepts, trying `first` (or else the policy's answers) in order.
   *
   * Returns the number of answers the game rejected first. Throws, naming the input, when the policy runs out of
   * untried answers or the game keeps rejecting them.
   */
  public static respond(player: IPlayer, policy: Policy, first?: ReadonlyArray<InputResponse>): number {
    const input = player.getWaitingFor();
    const what = input === undefined ? '?' : `${input.type} "${titleText(input.title)}"`;
    const tried = new Set<string>();
    let answers = first ?? policy.respond(Server.getPlayerModel(player));
    let rejections = 0;
    let lastError: unknown = 'no candidate answers';
    while (rejections < MAX_REJECTIONS) {
      const answer = answers.find((a) => !tried.has(JSON.stringify(a)));
      if (answer === undefined) {
        break;
      }
      tried.add(JSON.stringify(answer));
      try {
        player.process(answer);
        return rejections;
      } catch (e) {
        lastError = e;
        rejections++;
      }
      answers = policy.respond(Server.getPlayerModel(player));
    }
    throw new Error(`${player.name} stuck on ${what}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
}
