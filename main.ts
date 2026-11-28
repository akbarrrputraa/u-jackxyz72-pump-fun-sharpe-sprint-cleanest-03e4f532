// Clean Sharpe — entrypoint for the pump.fun Sharpe Sprint bounty.
//
// Speaks agent-fun/replay/v2 on stdin/stdout through the kit's shim: the harness
// sends a hello, then one batch per slot, then done; this bot answers each batch
// with exactly one reply carrying its orders. All trading logic lives in
// strategy.ts; this file only wires it to the wire. Diagnostics go to stderr;
// stdout carries replies only.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const bot = createStrategy(DEFAULT_PARAMS);
await runBot({
  ...bot,
  onHello(state) {
    console.error(
      `clean-sharpe hello: capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} positions, ` +
        `latency ${state.hello.latency_slots} slots`,
    );
  },
  onDone(state) {
    console.error(`clean-sharpe done: final cash ${state.account.cash_lamports} lamports after ${state.seq + 1} batches`);
  },
});

