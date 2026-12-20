import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { drainOutbox, routeInbound, type Channel } from "./channel.js";
import type { ChannelConfig } from "./config.js";
import type { Ledger } from "./ledger.js";
import type { Muse } from "./muse.js";

/** The module's default export is `(options) => Channel | Promise<Channel>`. Any messenger can be plugged in this way. */
export async function loadChannel(spec: ChannelConfig, cwd: string): Promise<Channel> {
  const mod = (await import(pathToFileURL(resolve(cwd, spec.module)).href)) as { default?: (o: unknown) => Channel | Promise<Channel> };
  if (typeof mod.default !== "function") throw new Error(`${spec.module}: default export must be a function returning a Channel`);
  const channel = await mod.default(spec.options ?? {});
  if (channel.name !== spec.name) throw new Error(`${spec.module}: channel.name is "${channel.name}" but config says "${spec.name}"`);
  return channel;
}

/** Sends queued messages and routes replies into the ledger. Answers to questions also become muse entries. */
export async function runChannelLoop(ledger: Ledger, muse: Muse, channel: Channel, signal: AbortSignal, pollMs = 2000): Promise<void> {
  const listening = channel
    .listen(routeInbound(ledger, channel, (q, a) => void muse.addAnswer(q, a)), signal)
    .catch((e: Error) => ledger.event("channel", "channel", `listen failed: ${e.message}`));
  while (!signal.aborted) {
    try {
      await drainOutbox(ledger, channel);
    } catch (e) {
      ledger.event("channel", "channel", `send failed: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  await listening;
}
