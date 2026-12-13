// Entrypoint for the Pump.fun Paper Sprint bot (agent-fun/replay/v2).
// The grader runs `node main.ts`; the wire protocol lives in the vendored
// kit shim and the trading logic in strategy.ts. Paper money only.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
