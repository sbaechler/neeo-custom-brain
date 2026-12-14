// RFC 5952 canonical IPv6 text form. Pure, no dependencies.

/** Parses 8 groups from an IPv6 literal (zone already stripped); undefined when it is not IPv6. */
function parseGroups(s: string): number[] | undefined {
  if (!s.includes(":")) return undefined;
  let tail: number[] = [];
  // embedded dotted IPv4 in the last 32 bits
  const m = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (m) {
    const o = [m[2]!, m[3]!, m[4]!, m[5]!].map(Number);
    if (o.some((n) => n > 255)) return undefined;
    tail = [(o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!];
    // keep the "::" or drop the single ":" that preceded the IPv4 part
    s = m[1]!.endsWith("::") ? m[1]! : m[1]!.slice(0, -1);
  }
  const want = 8 - tail.length;
  const parts = s.split("::");
  if (parts.length > 2) return undefined;
  const parse = (p: string): number[] | undefined => {
    if (p === "") return [];
    const out: number[] = [];
    for (const g of p.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parse(parts[0]!);
  if (!head) return undefined;
  if (parts.length === 1) {
    return head.length === want ? [...head, ...tail] : undefined;
  }
  const rest = parse(parts[1]!);
  if (!rest) return undefined;
  const fill = want - head.length - rest.length;
  if (fill < 1) return undefined; // "::" must stand for at least one group
  return [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
}

/**
 * Canonical RFC 5952 form of an IPv6 address: zone stripped, lower-case, no leading zeros,
 * the first longest run of >= 2 zero groups becomes "::". Anything that is not an IPv6
 * literal (IPv4, hostnames) is returned lower-cased and otherwise unchanged.
 */
export function canonicalIPv6(addr: string): string {
  const lower = addr.trim().toLowerCase();
  const g = parseGroups(lower.replace(/%.*$/, ""));
  if (!g) return lower;
  let bestAt = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) [bestAt, bestLen] = [i, j - i];
    i = j;
  }
  const hexs = g.map((n) => n.toString(16));
  if (bestLen < 2) return hexs.join(":");
  return hexs.slice(0, bestAt).join(":") + "::" + hexs.slice(bestAt + bestLen).join(":");
}
