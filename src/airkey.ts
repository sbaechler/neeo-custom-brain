// `GET /projects/checkAirkey?airkey=<hex>`: the remote's "is this the Brain I paired with?"
// check over Wi-Fi HTTP (docs/HARDWARE.md §3.2). The stock Brain answers `OK` when
// xxhash64(project.airkey, seed 42) matches and NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR otherwise.
//
// STATUS: the endpoint shape is certain. What is NOT verified is what exactly the remote sends:
// the airkey itself, or the xxhash64 of it, and in which text form. Until a real request has
// been captured (tests/live, `/projects/checkAirkey` in proxy_logs/), `checkAirkey` accepts every
// plausible encoding. With no airkey configured it answers OK, which is what HARDWARE.md §3.2
// recommends for an emulator (the airkey is also the 802.15.4 network key and lives only on
// the radio Brain; HA does not need to hold it).
// TODO(airkey): capture one real exchange, fix the single encoding, make mismatches strict.

export const AIRKEY_OK = "OK";
export const AIRKEY_MISMATCH = "NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR";
export const AIRKEY_HASH_SEED = 42n;

const HEX = /^(?:[0-9a-f]{2})+$/i;

/** All textual forms in which the remote might present the check value (lower-case). */
export function airkeyCandidates(airkeyHex: string): string[] {
  const key = airkeyHex.trim().toLowerCase();
  if (!HEX.test(key)) throw new Error("airkey must be a hex string");
  const raw = new Uint8Array(Buffer.from(key, "hex"));
  const hashes = [Bun.hash.xxHash64(raw, AIRKEY_HASH_SEED), Bun.hash.xxHash64(key, AIRKEY_HASH_SEED)];
  const out = new Set<string>([key]);
  for (const h of hashes) {
    out.add(h.toString(16).padStart(16, "0"));
    out.add(h.toString(16));
    out.add(h.toString(10));
    out.add(BigInt.asIntN(64, h).toString(10));
  }
  return [...out];
}

/** Returns the response body for a given `airkey` query value. */
export function checkAirkey(param: string | null | undefined, airkeyHex?: string): typeof AIRKEY_OK | typeof AIRKEY_MISMATCH {
  if (!airkeyHex) return AIRKEY_OK; // emulator mode, see header comment
  if (!param) return AIRKEY_MISMATCH;
  return airkeyCandidates(airkeyHex).includes(param.trim().toLowerCase()) ? AIRKEY_OK : AIRKEY_MISMATCH;
}

/** HTTP form: plain text body, status 200 in both cases (as the stock Brain does). */
export function airkeyResponse(url: URL, airkeyHex?: string): Response {
  return new Response(checkAirkey(url.searchParams.get("airkey"), airkeyHex), {
    headers: { "content-type": "text/plain" },
  });
}
