/** An address as a number: unsigned 32-bit integer for IPv4, 128-bit bigint for IPv6. IPv4-mapped IPv6 addresses read as IPv4. */
export type Address =
  | { readonly version: 4; readonly value: number }
  | { readonly version: 6; readonly value: bigint };
export interface Cidr { version: 4 | 6; network: bigint; bits: number }
/** CIDRs grouped by prefix length for O(K) hash lookups across distinct prefix lengths. */
export interface CidrPrefixIndex {
  readonly ipv4: ReadonlyMap<number, ReadonlySet<number>>;
  readonly ipv6: ReadonlyMap<number, ReadonlySet<bigint>>;
}
/** A client IP parsed once per request together with its formatted rate-limit bucket. */
export interface ClientAddress {
  readonly parsed: Address | null;
  readonly bucket: string;
}

const WIDTH = { 4: 32, 6: 128 } as const;

const parseIpv4 = (text: string): number | null => {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;
  return (((Number(parts[0]) << 24) | (Number(parts[1]) << 16) | (Number(parts[2]) << 8) | Number(parts[3])) >>> 0);
};

const parseIpv6 = (text: string): bigint | null => {
  // A dotted IPv4 tail (::ffff:192.0.2.1) is two hextets written another way.
  let tail: number | null = null;
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.', lastColon)) {
    tail = parseIpv4(text.slice(lastColon + 1));
    if (tail === null) return null;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const split = (half: string) => half === '' ? [] : half.split(':');
  const head = split(halves[0]!); const rest = halves.length === 2 ? split(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (!groups.every(group => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  const value = groups.reduce((total, group) => (total << 16n) | BigInt(`0x${group}`), 0n);
  return tail === null ? value : (value & ~0xffffffffn) | BigInt(tail);
};

export const parseAddress = (text: string): Address | null => {
  if (!text.includes(':')) {
    const value = parseIpv4(text);
    return value === null ? null : { version: 4, value };
  }
  const value = parseIpv6(text);
  if (value === null) return null;
  // ::ffff:0:0/96: the top 96 bits are 0...0ffff.
  return value >> 32n === 0xffffn
    ? { version: 4, value: Number(value & 0xffffffffn) } : { version: 6, value };
};

const formatIpv4 = (value: number) =>
  `${(value >>> 24) & 0xff}.${(value >>> 16) & 0xff}.${(value >>> 8) & 0xff}.${value & 0xff}`;

/** Format a parsed address into its anonymous rate-limit bucket without re-parsing. */
export const addressBucket = (address: Address | null): string => {
  if (!address) return 'ip:unknown';
  if (address.version === 4) return `ip:${formatIpv4(address.value)}`;
  const hextets = [112n, 96n, 80n, 64n].map(shift => ((address.value >> shift) & 0xffffn).toString(16));
  return `ip:${hextets.join(':')}::`;
};

/** Parse a client IP once and return both the parsed address and its formatted bucket. */
export const clientAddress = (ip: string | null): ClientAddress => {
  const parsed = ip === null ? null : parseAddress(ip);
  return { parsed, bucket: addressBucket(parsed) };
};

/**
 * The anonymous rate-limit bucket: the IPv4 address, or the IPv6 /64 written as its network address.
 * One IPv6 customer usually holds a whole /64, so a per-address bucket would give them 2^64 allowances.
 * The /64 is written without a slash because www trusts only `ip:` keys of [A-Za-z0-9.:_-].
 */
export const anonymousBucket = (ip: string | null): string =>
  addressBucket(ip === null ? null : parseAddress(ip));

const ipv4Network = (value: number, bits: number): number => (bits === 0 ? 0 : value >>> (32 - bits));

/** Parse `address/bits`; null for anything malformed, so a bad entry can never widen a range. */
export const parseCidr = (text: string): Cidr | null => {
  const [base, bitsText, extra] = text.split('/');
  if (extra !== undefined || bitsText === undefined || !/^\d{1,3}$/.test(bitsText)) return null;
  const address = parseAddress(base!);
  // A range is written in its own family: an IPv4-mapped IPv6 network is not accepted as an IPv4 range.
  const written = base!.includes(':') ? 6 : 4;
  if (!address || address.version !== written) return null;
  const bits = Number(bitsText);
  if (bits > WIDTH[address.version]) return null;
  const network = address.version === 4
    ? BigInt(ipv4Network(address.value, bits))
    : address.value >> BigInt(128 - bits);
  return { version: address.version, network, bits };
};

/** Group parsed CIDRs by prefix length into immutable Sets for fast membership checks. */
export const buildCidrPrefixIndex = (ranges: readonly Cidr[]): CidrPrefixIndex => {
  const ipv4 = new Map<number, Set<number>>();
  const ipv6 = new Map<number, Set<bigint>>();
  for (const range of ranges) {
    if (range.version === 4) {
      let networks = ipv4.get(range.bits);
      if (!networks) {
        networks = new Set<number>();
        ipv4.set(range.bits, networks);
      }
      networks.add(Number(range.network));
    } else {
      let networks = ipv6.get(range.bits);
      if (!networks) {
        networks = new Set<bigint>();
        ipv6.set(range.bits, networks);
      }
      networks.add(range.network);
    }
  }
  return { ipv4, ipv6 };
};

/** Test a pre-parsed address against a prefix-length-grouped CIDR index without BigInt on IPv4. */
export const inPrefixIndex = (address: Address | null, index: CidrPrefixIndex): boolean => {
  if (!address) return false;
  if (address.version === 4) {
    for (const [bits, networks] of index.ipv4) {
      if (networks.has(ipv4Network(address.value, bits))) return true;
    }
    return false;
  }
  for (const [bits, networks] of index.ipv6) {
    if (networks.has(address.value >> BigInt(128 - bits))) return true;
  }
  return false;
};

export const inRanges = (ip: string, ranges: readonly Cidr[] | CidrPrefixIndex): boolean => {
  const address = parseAddress(ip);
  if (!address) return false;
  if (!Array.isArray(ranges)) return inPrefixIndex(address, ranges as CidrPrefixIndex);
  return ranges.some(range => range.version === address.version
    && (address.version === 4
      ? ipv4Network(address.value, range.bits) === Number(range.network)
      : address.value >> BigInt(128 - range.bits) === range.network));
};
