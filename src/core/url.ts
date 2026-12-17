const CONTROL_OR_WS_RE = /[\u0000-\u0020\u007f]/
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const IPV6_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/
const IPV6_MAPPED_DOT_RE = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    !Number.isInteger(a) ||
    !Number.isInteger(b) ||
    !Number.isInteger(c) ||
    !Number.isInteger(d) ||
    a < 0 ||
    a > 255 ||
    b < 0 ||
    b > 255 ||
    c < 0 ||
    c > 255 ||
    d < 0 ||
    d > 255
  ) {
    return true
  }
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast / reserved / broadcast
  return false
}

/**
 * Returns true if a hostname refers to a loopback, private, link-local,
 * internal, or non-public address. Pure JS (safe in both worker and panel).
 */
export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  if (!rawHostname || typeof rawHostname !== 'string') return true

  let host = rawHostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  // Strip trailing DNS root dot(s) (e.g. "localhost." bypass)
  host = host.replace(/\.+$/, '')
  if (!host) return true

  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }

  const ipv4Match = host.match(IPV4_RE)
  if (ipv4Match) {
    return isPrivateIpv4Octets(
      Number.parseInt(ipv4Match[1], 10),
      Number.parseInt(ipv4Match[2], 10),
      Number.parseInt(ipv4Match[3], 10),
      Number.parseInt(ipv4Match[4], 10)
    )
  }

  if (host.includes(':')) {
    const zoneIdx = host.indexOf('%')
    const ipv6 = zoneIdx >= 0 ? host.slice(0, zoneIdx) : host
    if (
      ipv6 === '::' ||
      ipv6 === '::1' ||
      /^0+(?::0+){6}:0*[01]$/.test(ipv6)
    ) {
      return true
    }

    const mappedDot = ipv6.match(IPV6_MAPPED_DOT_RE)
    if (mappedDot) {
      return isPrivateOrLoopbackHost(mappedDot[1])
    }

    const mappedHex = ipv6.match(IPV6_MAPPED_HEX_RE)
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16)
      const lo = Number.parseInt(mappedHex[2], 16)
      return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff)
    }

    // Reject ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), NAT64, or unspecified prefixes
    if (
      /^f[cd][0-9a-f]{2}:/.test(ipv6) ||
      /^fe[89ab][0-9a-f]:/.test(ipv6) ||
      /^ff[0-9a-f]{2}:/.test(ipv6) ||
      ipv6.startsWith('64:ff9b::') ||
      ipv6.startsWith('::')
    ) {
      return true
    }

    return false
  }

  // Reject single-label non-FQDN hostnames (e.g. "metadata", "intranet")
  if (!host.includes('.')) {
    return true
  }

  return false
}

export function isLoopbackOnlyHost(rawHostname: string): boolean {
  let host = rawHostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  host = host.replace(/\.+$/, '')
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

/**
 * Parses and validates a strictly public `https://` URL (no credentials,
 * no whitespace/control chars, no private/loopback/internal hosts).
 */
export function parseSafePublicHttpsUrl(rawUrl: string): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_OR_WS_RE.test(trimmed)) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol !== 'https:') return null
  if (!parsed.hostname || parsed.username || parsed.password) return null
  if (isPrivateOrLoopbackHost(parsed.hostname)) return null
  return parsed
}

export function isSafePublicHttpsUrl(rawUrl: string): boolean {
  return parseSafePublicHttpsUrl(rawUrl) !== null
}
