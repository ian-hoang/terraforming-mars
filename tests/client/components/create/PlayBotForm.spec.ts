import {mount} from '@vue/test-utils';
import {expect} from 'chai';
import {globalConfig} from '../getLocalVue';
import PlayBotForm from '@/client/components/create/PlayBotForm.vue';
import {NewBotGameRequest} from '@/common/game/NewBotGameRequest';

describe('PlayBotForm', () => {
  let originalFetch: typeof fetch;
  let sent: {url: string, body: NewBotGameRequest} | undefined;

  beforeEach(() => {
    originalFetch = global.fetch;
    sent = undefined;
    // Capture the request, then fail so the page doesn't try to navigate.
    global.fetch = ((url: string, init: {body?: unknown}) => {
      sent = {url, body: JSON.parse(String(init.body))};
      return Promise.reject(new Error('stop after sending'));
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('sends the chosen settings and reports a failure', async () => {
    const wrapper = mount(PlayBotForm, globalConfig);
    await wrapper.find('[data-test=name]').setValue('Ian');
    await wrapper.find('[data-test=venus]').setValue(true);
    await wrapper.find('[data-test=draft]').setValue(false);
    await wrapper.find('[data-test=start]').trigger('click');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sent?.url).eq('api/creategame/bot');
    expect(sent?.body).deep.eq({
      name: 'Ian',
      expansions: {prelude: true, prelude2: false, venus: true, colonies: false, turmoil: false, promo: false},
      draft: false,
      board: 'Tharsis',
      firstPlayer: 'human',
    });
    expect(wrapper.find('[data-test=error]').text()).contains('stop after sending');
  });
});
