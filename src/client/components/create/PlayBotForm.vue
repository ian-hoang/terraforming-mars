<template>
  <div id="play-bot" class="create-game play-bot">
    <h1><span v-i18n>{{ constants.APP_NAME }}</span> — <span v-i18n>Play vs Bot</span></h1>
    <div class="create-game-form create-game-panel create-game--block">
      <p class="play-bot-intro" v-i18n>
        A 2-player game against the server's bot. It only sees what a player in its seat would see, and it moves on its own.
      </p>
      <div class="create-game-page-container">
        <div class="create-game-page-column">
          <h4 v-i18n>Your name</h4>
          <input
            class="form-input create-game-player-name play-bot-name"
            data-test="name"
            :maxlength="constants.MAX_PLAYER_NAME_LENGTH"
            placeholder="You"
            v-model="name">

          <h4 class="play-bot-subheading" v-i18n>Who goes first</h4>
          <template v-for="option in firstPlayerOptions" :key="option.value">
            <input type="radio" name="firstPlayer" :value="option.value" :id="'firstPlayer-' + option.value" v-model="firstPlayer">
            <label :for="'firstPlayer-' + option.value"><span v-i18n>{{ option.label }}</span></label>
          </template>
        </div>

        <div class="create-game-page-column">
          <h4 v-i18n>Expansions</h4>
          <input type="checkbox" id="playBot-corpera" checked disabled>
          <label for="playBot-corpera" class="expansion-button">
            <div class="create-game-expansion-icon expansion-icon-CE"></div>
            <span v-i18n>Corporate Era</span>
          </label>
          <template v-for="expansion in expansionOptions" :key="expansion.key">
            <input type="checkbox" :id="'playBot-' + expansion.key" :data-test="expansion.key" v-model="expansions[expansion.key]">
            <label :for="'playBot-' + expansion.key" class="expansion-button">
              <div :class="'create-game-expansion-icon ' + expansion.icon"></div>
              <span v-i18n>{{ expansion.label }}</span>
            </label>
          </template>
        </div>

        <div class="create-game-page-column">
          <h4 v-i18n>Board</h4>
          <template v-for="option in BOT_GAME_BOARDS" :key="option">
            <input type="radio" name="board" :value="option" :id="'board-' + option" v-model="board">
            <label :for="'board-' + option"><span v-i18n>{{ option === 'random' ? 'Random' : option }}</span></label>
          </template>

          <h4 class="play-bot-subheading" v-i18n>Options</h4>
          <input type="checkbox" id="playBot-draft" data-test="draft" v-model="draft">
          <label for="playBot-draft"><span v-i18n>Draft variant</span></label>
        </div>
      </div>

      <div class="create-game-action-row">
        <div class="create-game-action">
          <AppButton class="create-game-action-gap" title="Start game" size="big" data-test="start" :disabled="starting" @click="startGame" />
          <span v-if="error" class="play-bot-error" data-test="error">{{ error }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {reactive, ref} from 'vue';
import AppButton from '@/client/components/common/AppButton.vue';
import * as constants from '@/common/constants';
import {paths} from '@/common/app/paths';
import {
  BOT_GAME_BOARDS,
  BotGameBoard,
  BotGameExpansion,
  BotGameFirstPlayer,
  NewBotGameRequest,
  NewBotGameResponse,
} from '@/common/game/NewBotGameRequest';

const expansionOptions: ReadonlyArray<{key: BotGameExpansion, label: string, icon: string}> = [
  {key: 'prelude', label: 'Prelude', icon: 'expansion-icon-prelude'},
  {key: 'prelude2', label: 'Prelude 2', icon: 'expansion-icon-prelude2'},
  {key: 'venus', label: 'Venus Next', icon: 'expansion-icon-venus'},
  {key: 'colonies', label: 'Colonies', icon: 'expansion-icon-colony'},
  {key: 'turmoil', label: 'Turmoil', icon: 'expansion-icon-turmoil'},
  {key: 'promo', label: 'Promos', icon: 'expansion-icon-promo'},
];

const firstPlayerOptions: ReadonlyArray<{value: BotGameFirstPlayer, label: string}> = [
  {value: 'human', label: 'You'},
  {value: 'bot', label: 'Bot'},
  {value: 'random', label: 'Random'},
];

const name = ref('');
const firstPlayer = ref<BotGameFirstPlayer>('human');
const board = ref<BotGameBoard>('Tharsis');
const draft = ref(false);
const expansions = reactive<Record<BotGameExpansion, boolean>>({
  prelude: true,
  prelude2: false,
  venus: false,
  colonies: false,
  turmoil: false,
  promo: false,
});
const starting = ref(false);
const error = ref('');

/* Creates the game and takes the player straight to their seat. */
async function startGame() {
  starting.value = true;
  error.value = '';
  const request: NewBotGameRequest = {
    name: name.value,
    expansions: {...expansions},
    draft: draft.value,
    board: board.value,
    firstPlayer: firstPlayer.value,
  };
  try {
    const response = await fetch(paths.API_CREATEGAME_BOT, {
      method: 'POST',
      body: JSON.stringify(request),
      headers: {'Content-Type': 'application/json'},
    });
    if (!response.ok) {
      throw new Error(await response.text() || response.statusText);
    }
    const game: NewBotGameResponse = await response.json();
    window.location.href = `${paths.PLAYER}?id=${game.playerId}`;
  } catch (e) {
    error.value = `Couldn't start the game: ${e instanceof Error ? e.message : String(e)}`;
    starting.value = false;
  }
}
</script>
