// IR action sequences: parsing and validation shared by the GUI config check and the command hook.

export const SEQUENCE_NAME = /^[A-Za-z0-9_-]{1,40}$/;
export const MAX_SEQUENCE_STEPS = 32;
export const MIN_WAIT_MS = 1;
export const MAX_WAIT_MS = 30000;

export type SequenceStep = { kind: "ir"; device: string; command: string } | { kind: "wait"; ms: number };

/** `ir/<device>/<command>` with URL-encoded segments, or undefined when malformed. */
export function parseIrTarget(target: string): { device: string; command: string } | undefined {
  const parts = target.split("/");
  if (parts.length !== 3 || parts[0] !== "ir" || !parts[1] || !parts[2]) return undefined;
  try {
    return { device: decodeURIComponent(parts[1]), command: decodeURIComponent(parts[2]) };
  } catch {
    return undefined;
  }
}

/** Parses one step string (`ir/<device>/<command>` or `wait/<ms>`); throws an Error with a clear message. */
export function parseSequenceStep(step: unknown): SequenceStep {
  if (typeof step !== "string") throw new Error(`step must be a string, got ${typeof step}`);
  const shown = JSON.stringify(step.slice(0, 80));
  if (step.startsWith("wait/")) {
    const arg = step.slice(5);
    const ms = /^[0-9]{1,6}$/.test(arg) ? Number(arg) : NaN;
    if (!(ms >= MIN_WAIT_MS && ms <= MAX_WAIT_MS)) throw new Error(`step ${shown}: wait needs an integer ${MIN_WAIT_MS}..${MAX_WAIT_MS} (ms)`);
    return { kind: "wait", ms };
  }
  if (step.startsWith("ir/")) {
    const t = parseIrTarget(step);
    if (!t) throw new Error(`step ${shown}: expected ir/<device>/<command> with URL-encoded segments`);
    return { kind: "ir", ...t };
  }
  throw new Error(`step ${shown}: expected ir/<device>/<command> or wait/<ms>`);
}

/** Parses a whole sequence (1..MAX_SEQUENCE_STEPS steps); throws an Error naming the bad step. */
export function parseSequence(steps: unknown): SequenceStep[] {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_SEQUENCE_STEPS) {
    throw new Error(`needs 1..${MAX_SEQUENCE_STEPS} steps`);
  }
  return steps.map((s, i) => {
    try {
      return parseSequenceStep(s);
    } catch (e) {
      throw new Error(`step ${i + 1}: ${(e as Error).message}`);
    }
  });
}
