import net from "node:net"

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "100.100.100.200",
  "192.0.0.192",
])

function isBlockedIPv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c, d] = parts as [number, number, number, number]
  // 0.0.0.0/8 unspecified, 169.254.0.0/16 link-local & cloud IMDS, 224.0.0.0/4 multicast/reserved
  if (a === 0 || (a === 169 && b === 254) || a >= 224) return true
  // Alibaba Cloud IMDS (100.100.100.200) and Oracle Cloud IMDS (192.0.0.192)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true
  if (a === 192 && b === 0 && c === 0 && d === 192) return true
  return false
}

function ipv4FromWords(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function parseIPv6Words(ip: string): number[] | undefined {
  if (!net.isIPv6(ip)) return undefined
  let working = ip.toLowerCase()
  const lastColon = working.lastIndexOf(":")
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1)
    if (!net.isIPv4(v4Part)) return undefined
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10))
    const hi = ((octets[0]! << 8) | octets[1]!) >>> 0
    const lo = ((octets[2]! << 8) | octets[3]!) >>> 0
    working = `${working.slice(0, lastColon)}:${hi.toString(16)}:${lo.toString(16)}`
  }
  const halves = working.split("::")
  if (halves.length > 2) return undefined
  const parsePart = (part: string) =>
    part === "" ? [] : part.split(":").map((seg) => Number.parseInt(seg, 16))
  const left = parsePart(halves[0]!)
  const right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (left.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return undefined
  if (right.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return undefined
  if (halves.length === 1) return left.length === 8 ? left : undefined
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

export function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const rawHost = hostname.replace(/^\[|\]$/g, "").split("%")[0]!.trim().toLowerCase()
  if (!rawHost) return true
  if (BLOCKED_METADATA_HOSTS.has(rawHost) || rawHost.endsWith(".metadata.google.internal")) return true
  if (net.isIPv4(rawHost)) return isBlockedIPv4(rawHost)
  if (!net.isIPv6(rawHost)) return false

  const w = parseIPv6Words(rawHost)
  if (!w) return true
  // Unspecified `::`
  if (w.every((word) => word === 0)) return true
  // Loopback `::1` is explicitly allowed for local dev workflows
  if (w.slice(0, 7).every((word) => word === 0) && w[7] === 1) return false
  // IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, SIIT `::ffff:0:w.x.y.z`
  if (w.slice(0, 5).every((word) => word === 0) && w[5] === 0xffff) return isBlockedIPv4(ipv4FromWords(w[6]!, w[7]!))
  if (w.slice(0, 6).every((word) => word === 0)) return isBlockedIPv4(ipv4FromWords(w[6]!, w[7]!))
  if (w.slice(0, 4).every((word) => word === 0) && w[4] === 0xffff && w[5] === 0) {
    return isBlockedIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`
  if (
    w[0] === 0x0064 &&
    w[1] === 0xff9b &&
    ((w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) || w[2] === 0x0001)
  ) {
    return isBlockedIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // 6to4 `2002::/16`
  if (w[0] === 0x2002) return isBlockedIPv4(ipv4FromWords(w[1]!, w[2]!))
  // Teredo `2001:0000::/32`
  if (w[0] === 0x2001 && w[1] === 0x0000 && isBlockedIPv4(ipv4FromWords(w[6]! ^ 0xffff, w[7]! ^ 0xffff))) {
    return true
  }
  // AWS IPv6 IMDS `fd00:ec2::254`
  if (w[0] === 0xfd00 && w[1] === 0x0ec2 && w.slice(2, 7).every((word) => word === 0) && w[7] === 0x0254) return true
  // Link-local `fe80::/10` and multicast `ff00::/8`
  if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xff00) === 0xff00) return true
  return false
}

export function assertNotCloudMetadataUrl(url: URL): void {
  if (isBlockedMetadataOrLinkLocalHost(url.hostname)) {
    throw new Error("Requests to cloud instance metadata, link-local, multicast, or unspecified addresses are blocked.")
  }
}
