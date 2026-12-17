// NEEOlink commands whose target is `ir/<device>/<command>` (URL-encoded segments) are sent
// as IR through IrService. Any other target is left to the next hook (undefined).
import { CODE } from "./coap.ts";
import type { HandlerResult } from "./coap-bridge.ts";
import type { CommandHook } from "./commands.ts";
import type { IrService } from "./ir.ts";

/** Fire-and-forget presses of one target that may wait in the queue. A held key repeats every
 *  ~80 ms; without a cap the queue would keep sending long after the key is released. */
export const MAX_PENDING_PER_TARGET = 2;

export function createIrCommandHook(service: Pick<IrService, "trigger">, log: (line: string) => void): CommandHook {
  const pending = new Map<string, number>();
  const run = async (device: string, command: string): Promise<HandlerResult> => {
    try {
      const r = await service.trigger(device, command);
      if (r.error) {
        log(`ir    ${JSON.stringify(device)} ${JSON.stringify(command)} ${r.error}`);
        return { code: CODE.NOT_FOUND };
      }
      const attempts = r.ok ? "" : ` attempts=${r.failed?.attempts} status=${r.failed?.status}`;
      log(`ir    ${JSON.stringify(device)} ${JSON.stringify(command)} ${r.ok ? "ok" : "fail"}${attempts}`);
      return { code: r.ok ? CODE.CHANGED : CODE.BAD_GATEWAY };
    } catch (e) {
      log(`ir    ${JSON.stringify(device)} ${JSON.stringify(command)} fail: ${(e as Error).message}`);
      return { code: CODE.BAD_GATEWAY };
    }
  };

  return async (cmd) => {
    const parts = cmd.target.split("/");
    if (parts[0] !== "ir") return undefined;
    let device: string, command: string;
    try {
      if (parts.length !== 3 || !parts[1] || !parts[2]) throw new Error("expected ir/<device>/<command>");
      device = decodeURIComponent(parts[1]);
      command = decodeURIComponent(parts[2]);
    } catch {
      log(`ir    unknown target ${JSON.stringify(cmd.target.slice(0, 80))}`);
      return { code: CODE.NOT_FOUND };
    }
    if (cmd.wantsAnswer) return run(device, command);
    const key = `${device}\0${command}`;
    const n = pending.get(key) ?? 0;
    if (n >= MAX_PENDING_PER_TARGET) {
      log(`ir    ${JSON.stringify(device)} ${JSON.stringify(command)} dropped (${n} pending)`);
      return { code: CODE.CHANGED };
    }
    pending.set(key, n + 1);
    // run() never rejects; its outcome is logged.
    void run(device, command).finally(() => {
      const left = (pending.get(key) ?? 1) - 1;
      if (left > 0) pending.set(key, left); else pending.delete(key);
    });
    return { code: CODE.CHANGED };
  };
}
