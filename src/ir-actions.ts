// NEEOlink commands whose target is `ir/<device>/<command>` (URL-encoded segments) are sent
// as IR through IrService. Any other target is left to the next hook (undefined).
import { CODE } from "./coap.ts";
import type { HandlerResult } from "./coap-bridge.ts";
import type { CommandHook } from "./commands.ts";
import type { IrService } from "./ir.ts";
import { parseIrTarget, parseSequence, type SequenceStep } from "./sequences.ts";

/** Fire-and-forget presses of one target that may wait in the queue. A held key repeats every
 *  ~80 ms; without a cap the queue would keep sending long after the key is released. */
export const MAX_PENDING_PER_TARGET = 2;

export interface IrHookOptions {
  /** Named sequences (`seq/<name>` targets); steps as in the GUI config. */
  sequences?: Record<string, string[]>;
  /** Replaceable in tests so `wait/<ms>` steps do not really wait. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createIrCommandHook(service: Pick<IrService, "trigger">, log: (line: string) => void, opts: IrHookOptions = {}): CommandHook {
  const sleep = opts.sleep ?? realSleep;
  const sequences = new Map<string, SequenceStep[]>();
  for (const [name, steps] of Object.entries(opts.sequences ?? {})) sequences.set(name, parseSequence(steps));
  const running = new Set<string>();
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

  // Steps run strictly in order through the same IrService queue as single sends. A failing step is
  // logged and the sequence goes on, so one bad step does not leave the room half switched.
  const runSequence = async (name: string, steps: SequenceStep[]): Promise<HandlerResult> => {
    log(`seq   ${JSON.stringify(name)} start`);
    let failed = 0;
    for (const step of steps) {
      if (step.kind === "wait") {
        await sleep(step.ms);
      } else if ((await run(step.device, step.command)).code !== CODE.CHANGED) {
        failed++;
      }
    }
    log(`seq   ${JSON.stringify(name)} done ${failed ? "fail" : "ok"} (${failed} failed)`);
    return { code: failed ? CODE.BAD_GATEWAY : CODE.CHANGED };
  };

  return async (cmd) => {
    const parts = cmd.target.split("/");
    if (parts[0] === "seq") {
      const name = parts.length === 2 ? parts[1]! : "";
      const steps = sequences.get(name);
      if (!steps) {
        log(`seq   unknown sequence ${JSON.stringify(cmd.target.slice(0, 80))}`);
        return { code: CODE.NOT_FOUND };
      }
      if (running.has(name)) {
        log(`seq   ${JSON.stringify(name)} dropped (running)`);
        return { code: CODE.CHANGED };
      }
      running.add(name);
      // runSequence() never rejects (run() catches); its outcome is logged.
      const done = runSequence(name, steps).finally(() => running.delete(name));
      return cmd.wantsAnswer ? done : { code: CODE.CHANGED };
    }
    if (parts[0] !== "ir") return undefined;
    const t = parseIrTarget(cmd.target);
    if (!t) {
      log(`ir    unknown target ${JSON.stringify(cmd.target.slice(0, 80))}`);
      return { code: CODE.NOT_FOUND };
    }
    const { device, command } = t;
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
