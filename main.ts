// Pump.fun 6H Paper Sprint bot: graduation-zone momentum plus guardrail probes.
// The grader runs `node /bot/main.ts`; strategy.ts holds the trading logic and
// vendor/makefun-bot.ts is the kit SDK shim, copied byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
