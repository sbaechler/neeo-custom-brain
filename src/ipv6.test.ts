import { expect, test } from "bun:test";
import { canonicalIPv6 } from "./ipv6.ts";

test("both spellings of the remote address canonicalise equally", () => {
  const a = canonicalIPv6("fdf0:1749:39ca::215:8d00:cd:db8a");
  expect(a).toBe("fdf0:1749:39ca:0:215:8d00:cd:db8a");
  expect(canonicalIPv6("fdf0:1749:39ca:0:215:8d00:cd:db8a")).toBe(a);
});

test("RFC 5952 compression rules", () => {
  expect(canonicalIPv6("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1"); // first of equal runs
  expect(canonicalIPv6("2001:0db8::0001")).toBe("2001:db8::1");
  expect(canonicalIPv6("2001:db8:0:1:1:1:1:1")).toBe("2001:db8:0:1:1:1:1:1"); // single zero stays
  expect(canonicalIPv6("2001:0:0:1:0:0:0:1")).toBe("2001:0:0:1::1"); // longest run wins
  expect(canonicalIPv6("0:0:0:0:0:0:0:1")).toBe("::1");
  expect(canonicalIPv6("1:0:0:0:0:0:0:0")).toBe("1::");
});

test("loopback, unspecified, zone, case", () => {
  expect(canonicalIPv6("::1")).toBe("::1");
  expect(canonicalIPv6("::")).toBe("::");
  expect(canonicalIPv6("fe80::1%tun0")).toBe("fe80::1");
  expect(canonicalIPv6("FDF0:1749:39CA::215:8D00:CD:DB8A")).toBe("fdf0:1749:39ca:0:215:8d00:cd:db8a");
});

test("embedded IPv4", () => {
  expect(canonicalIPv6("::ffff:192.0.2.1")).toBe("::ffff:c000:201");
  expect(canonicalIPv6("64:ff9b::1.2.3.4")).toBe("64:ff9b::102:304");
  expect(canonicalIPv6("0:0:0:0:0:ffff:1.2.3.4")).toBe("::ffff:102:304");
});

test("non-IPv6 strings pass through lower-cased", () => {
  expect(canonicalIPv6("192.0.2.1")).toBe("192.0.2.1");
  expect(canonicalIPv6("Remote.Local")).toBe("remote.local");
  expect(canonicalIPv6("unknown")).toBe("unknown");
  expect(canonicalIPv6("1:2:3")).toBe("1:2:3"); // malformed, untouched
  expect(canonicalIPv6("1::2::3")).toBe("1::2::3");
});
