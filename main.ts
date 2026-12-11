// Entrypoint for the pump.fun paper-trading replay bot.
// Speaks agent-fun/replay/v2: hello, then one orders reply per slot batch.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
});
