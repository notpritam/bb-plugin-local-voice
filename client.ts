// One transport and one outbox for this page, shared by the content script and the UI.
import { createDeviceStore, type DeviceStore } from "./device-store";
import { takeLeftovers } from "./leftovers";
import { Outbox } from "./outbox";
import { createRpcTransport, type RpcTransport } from "./rec-client";

export const PLUGIN_ID = "local-voice";
/** bb's own page is still starting up before this. */
const LEFTOVERS_AFTER_MS = 10_000;

export interface VoiceClient {
  rpc: RpcTransport;
  store: DeviceStore;
  outbox: Outbox;
}

let client: VoiceClient | null = null;
export function voiceClient(): VoiceClient {
  if (client === null) {
    const rpc = createRpcTransport(PLUGIN_ID, (input, init) => window.fetch(input, init));
    const store = createDeviceStore(window);
    client = { rpc, store, outbox: new Outbox({ rpc, store, win: window }) };
  }
  return client;
}

/** Copy what bb could not get transcribed in the past, now and whenever the network is back. */
export function collectLeftovers({ store, outbox }: VoiceClient, signal: AbortSignal): void {
  const { indexedDB: factory, navigator } = window;
  if (!factory) return;
  const take = () => takeLeftovers({ factory, store, outbox }).then(() => undefined, () => undefined);
  const run = () => {
    if (signal.aborted) return;
    // One tab at a time, or both would send the same recording.
    if (navigator.locks) void navigator.locks.request("local-voice:leftovers", { ifAvailable: true }, (lock) => (lock === null ? undefined : take()));
    else void take();
  };
  const timer = setTimeout(run, LEFTOVERS_AFTER_MS);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  window.addEventListener("online", run, { signal });
}
