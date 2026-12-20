import type { Ledger } from "./ledger.js";

/**
 * A two-way line to a human (Telegram, Discord, email, ...). Adapters are small and can be
 * written by the agent itself; the ledger outbox/inbox is the only coupling.
 */
export interface Channel {
  readonly name: string;
  /** Deliver text and return an adapter-level reference used to match replies. */
  send(text: string, kind: "notify" | "ask"): Promise<string>;
  /** Long-running receive loop. Must resolve when the signal aborts. */
  listen(onMessage: (text: string, replyToRef?: string) => void, signal: AbortSignal): Promise<void>;
}

export async function drainOutbox(ledger: Ledger, channel: Channel): Promise<number> {
  let sent = 0;
  for (const msg of ledger.pendingOutbox(channel.name)) {
    ledger.markSent(msg.id, await channel.send(msg.text, msg.kind as "notify" | "ask"));
    sent++;
  }
  return sent;
}

export function routeInbound(
  ledger: Ledger,
  channel: Channel,
  onAnswer?: (question: string, answer: string) => void,
): (text: string, replyToRef?: string) => void {
  return (text, replyToRef) => {
    const asked = replyToRef ? ledger.outboxByRef(channel.name, replyToRef) : undefined;
    ledger.receive(channel.name, text, asked?.id);
    if (asked && asked.kind === "ask") onAnswer?.(asked.text, text);
  };
}
