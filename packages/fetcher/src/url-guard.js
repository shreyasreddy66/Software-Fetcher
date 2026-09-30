"use strict";

// SSRF guard for outbound HTTP(S) requests.
//
// Every URL the fetcher requests comes from config/software.json (an
// operator-controlled file), but the servers it talks to can issue HTTP
// redirects, and a redirect target is attacker-influenceable — a tracked
// vendor host could 3xx-redirect us to an internal address (cloud metadata at
// 169.254.169.254, a loopback admin panel, a private-range service, etc.).
// That is the real SSRF surface (CWE-918).
//
// assertSafeUrl() is called before the INITIAL request and again for EVERY
// redirect hop. It enforces the scheme allowlist and blocks any URL whose host
// resolves to a private / loopback / link-local / metadata address. Resolving
// the host first (rather than trusting the literal) also blunts DNS-rebinding
// to an internal IP.

const dns = require("dns").promises;
const net = require("net");

// Only these schemes may be requested. Config is entirely https today; http is
// allowed so a legitimate mirror redirect to http:// still works, but both are
// still subject to the private-address checks below.
const ALLOWED_PROTOCOLS = new Set(["https:", "http:"]);

/**
 * Is an IPv4 address in a private / loopback / link-local / reserved range
 * that must never be reachable via an outbound fetch?
 */
function isBlockedIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true; // malformed → treat as unsafe
  }
  const [a, b] = p;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. 169.254.169.254 metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

/**
 * Is an IPv6 address a loopback / link-local / unique-local / mapped-internal
 * address that must be blocked?
 */
function isBlockedIPv6(ip) {
  const addr = ip.toLowerCase().split("%")[0]; // strip any zone id
  if (addr === "::1" || addr === "::") return true; // loopback / unspecified
  if (addr.startsWith("fe80")) return true; // link-local
  if (addr.startsWith("fc") || addr.startsWith("fd")) return true; // fc00::/7 unique-local
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) — validate the embedded IPv4.
  const mapped = addr.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIPv4(mapped[1]);
  return false;
}

function isBlockedIp(ip) {
  if (net.isIPv4(ip)) return isBlockedIPv4(ip);
  if (net.isIPv6(ip)) return isBlockedIPv6(ip);
  return true; // not a recognizable IP → unsafe
}

/**
 * Validate a URL before it is requested. Rejects (throws) when:
 *   - the URL is malformed,
 *   - the scheme is not http(s),
 *   - the host resolves to a private / loopback / link-local / metadata IP.
 *
 * @param {string} rawUrl
 * @returns {Promise<URL>} the parsed URL when it is safe to request
 */
async function assertSafeUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch (_) {
    throw new Error(`Blocked request to invalid URL: ${rawUrl}`);
  }

  if (!ALLOWED_PROTOCOLS.has(u.protocol)) {
    throw new Error(`Blocked request with disallowed scheme "${u.protocol}" (${rawUrl})`);
  }

  const host = u.hostname;

  // If the host is already a literal IP, check it directly.
  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error(`Blocked request to non-public address ${host} (${rawUrl})`);
    }
    return u;
  }

  // Otherwise resolve every address the host maps to and block if ANY is
  // internal (defends against a hostname that resolves to a private IP, and
  // against split A/AAAA answers).
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch (err) {
    throw new Error(`Blocked request: could not resolve host "${host}" (${rawUrl}): ${err.message}`);
  }

  if (!addresses.length) {
    throw new Error(`Blocked request: host "${host}" resolved to no addresses (${rawUrl})`);
  }

  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new Error(
        `Blocked request: host "${host}" resolves to non-public address ${address} (${rawUrl})`
      );
    }
  }

  return u;
}

module.exports = { assertSafeUrl, isBlockedIp };
