import { BlockList, isIP } from "node:net";

export const NETWORK_SOURCE_CLASSES = ["loopback", "private", "tailnet", "public"] as const;
export type NetworkSourceClass = (typeof NETWORK_SOURCE_CLASSES)[number];

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

// Tailscale's ULA prefix sits inside fc00::/7, so tailnet must be checked before private.
const TAILNET = new BlockList();
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["169.254.0.0", 16],
] as const) {
  PRIVATE.addSubnet(network, prefix, "ipv4");
}
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");

/** Dual-stack listeners report IPv4 peers as `::ffff:a.b.c.d`; link-local peers may carry a zone. */
export function normalizeSourceAddress(address: string | undefined): string | null {
  if (!address) {
    return null;
  }
  const trimmed = address.trim();
  if (!trimmed) {
    return null;
  }
  const bare = trimmed.split("%")[0]!.toLowerCase();
  const mapped = bare.startsWith("::ffff:") ? bare.slice(7) : null;
  const unmapped = mapped !== null && isIP(mapped) === 4 ? mapped : bare;
  return isIP(unmapped) === 0 ? null : unmapped;
}

/** Classify a peer IP address into loopback / tailnet / private / public, or null if invalid/missing. */
export function classifyNetworkSource(rawAddress: string | undefined): NetworkSourceClass | null {
  const address = normalizeSourceAddress(rawAddress);
  if (address === null) {
    return null;
  }
  const type = isIP(address) === 6 ? "ipv6" : "ipv4";
  if (LOOPBACK.check(address, type)) {
    return "loopback";
  }
  if (TAILNET.check(address, type)) {
    return "tailnet";
  }
  return PRIVATE.check(address, type) ? "private" : "public";
}

export interface NetworkSourceAdmission {
  allowed: boolean;
  sourceClass: NetworkSourceClass | null;
  normalizedAddress: string | null;
  reason?:
    | "loopback_bind"
    | "public_allowed"
    | "local_source"
    | "public_source_refused"
    | "unknown_source_refused";
}

export function evaluateNetworkSourceAdmission(opts: {
  bindHost: string;
  remoteAddress: string | undefined;
  allowPublicSources?: boolean;
}): NetworkSourceAdmission {
  const normalizedAddress = normalizeSourceAddress(opts.remoteAddress);
  const sourceClass = classifyNetworkSource(opts.remoteAddress);

  if (
    opts.bindHost.trim().toLowerCase() === "localhost" ||
    classifyNetworkSource(opts.bindHost) === "loopback"
  ) {
    return {
      allowed: true,
      sourceClass,
      normalizedAddress,
      reason: "loopback_bind",
    };
  }

  if (opts.allowPublicSources === true) {
    return {
      allowed: true,
      sourceClass,
      normalizedAddress,
      reason: "public_allowed",
    };
  }

  if (sourceClass === "loopback" || sourceClass === "private" || sourceClass === "tailnet") {
    return {
      allowed: true,
      sourceClass,
      normalizedAddress,
      reason: "local_source",
    };
  }

  if (sourceClass === "public") {
    return {
      allowed: false,
      sourceClass,
      normalizedAddress,
      reason: "public_source_refused",
    };
  }

  return {
    allowed: false,
    sourceClass: null,
    normalizedAddress: null,
    reason: "unknown_source_refused",
  };
}
