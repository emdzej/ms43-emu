import faults from './faults.json';

/** Fault table generated from the ms43-wiki data (MS430DS0 SGBD): code -> texts, type bits, environment conditions. */
interface FaultDef { de: string; en: string | null; bits: Record<string, string>; env: [string, string, number, number][] }
const FAULTS = faults as unknown as Record<string, FaultDef>;

export interface DecodedLine { label: string; value: string }
export interface Decoded { title: string; lines: DecodedLine[]; error?: string }

const hexBytes = (s: string) => s.trim().split(/\s+/).filter(Boolean).map((x) => parseInt(x, 16));
const ascii = (b: number[]) => String.fromCharCode(...b.filter((x) => x >= 32 && x < 127)).trim();
const UNIT: Record<string, string> = { 'Grad C': '°C', 'Grad CRK': '° crank', dez: '' };
const hx = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');

/** Split a DS2 frame: address, length (whole frame), status, data, XOR checksum. */
export function parseFrame(bytes: number[]): { addr: number; status: number; data: number[]; ckOk: boolean } | null {
  if (bytes.length < 4 || bytes[1] !== bytes.length) return null;
  const ck = bytes.slice(0, -1).reduce((a, b) => a ^ b, 0);
  return { addr: bytes[0]!, status: bytes[2]!, data: bytes.slice(3, -1), ckOk: ck === bytes[bytes.length - 1] };
}

const STATUS: Record<number, string> = { 0xa0: 'OK', 0xa1: 'busy, repeat', 0xa2: 'rejected', 0xa3: 'parameter error', 0xff: 'not supported' };

/** IDENT layout [verified from the SGBD, see ms43-wiki communication/ds2]: ASCII fields at fixed offsets of the frame. */
function ident(data: number[]): DecodedLine[] {
  const f = (a: number, b: number) => ascii(data.slice(a - 3, b - 3 + 1));
  const week = f(18, 19), year = f(20, 21);
  return [
    { label: 'BMW part number', value: f(3, 9) },
    { label: 'Hardware number', value: f(10, 11) },
    { label: 'Coding index', value: f(12, 13) },
    { label: 'Diagnosis index', value: f(14, 15) },
    { label: 'Bus index', value: f(16, 17) },
    { label: 'Manufactured', value: `week ${week}, year ${year}` },
    { label: 'Supplier number', value: f(22, 31) },
    { label: 'Software number', value: f(32, 33) },
    { label: 'Change index', value: f(34, 35) },
    { label: 'Production number', value: f(36, data.length + 2) },
    { label: 'Raw ASCII', value: ascii(data) },
  ];
}

/** One 10-byte fault entry: code, type byte, 2 bytes not decoded, 4 environment values, 2 not decoded. */
function faultEntry(e: number[]): DecodedLine[] {
  const code = e[0]!, art = e[1]!;
  const def = FAULTS[String(code)];
  const lines: DecodedLine[] = [];
  const flags = [
    art & 0x40 ? 'present now' : 'not present now',
    art & 0x80 ? 'sporadic' : 'static',
    art & 0x20 ? 'debounced' : 'not debounced',
    art & 0x10 ? 'emission relevant' : 'not emission relevant',
  ];
  const types = def ? Object.entries(def.bits).filter(([n]) => art & (1 << Number(n))).map(([, t]) => t) : [];
  lines.push({
    label: `#${code} (0x${hx(code)})`,
    value: `${def ? def.en ?? def.de : 'unknown fault location'}${def?.en && def.de !== def.en ? ` [${def.de}]` : ''}`,
  });
  lines.push({ label: '  state', value: `${flags.join(', ')}${types.length ? '; ' + types.join(', ') : ''}  (type byte 0x${hx(art)})` });
  if (def) {
    const env = def.env.map(([name, unit, factor, offset], i) => {
      const v = e[4 + i]! * factor + offset;
      return `${name} = ${Number.isInteger(v) ? v : v.toFixed(2)}${(UNIT[unit] ?? unit) ? ' ' + (UNIT[unit] ?? unit) : ''}`;
    });
    lines.push({ label: '  environment', value: env.join(', ') });
  }
  lines.push({ label: '  raw', value: e.map(hx).join(' ') });
  return lines;
}

/** Decode a response by its request (without checksum). Returns null for requests with no decoder. */
export function decode(request: string, response: string): Decoded | null {
  const req = hexBytes(request);
  let bytes = hexBytes(response);
  const echo = [...req, req.reduce((a, b) => a ^ b, 0)];
  if (bytes.length > echo.length && echo.every((b, i) => bytes[i] === b)) bytes = bytes.slice(echo.length); // K-line echo first
  const rsp = parseFrame(bytes);
  const key = req.slice(0, 4).map(hx).join(' ');
  const is = (p: string) => key.startsWith(p);
  if (!is('12 04 00') && !is('12 05 04 00') && !is('12 05 04 01')) return null;
  const title = is('12 04 00') ? 'IDENT' : is('12 05 04 00') ? 'Fault memory header' : 'Fault memory entries';
  if (!rsp) return { title, lines: [], error: 'incomplete or malformed frame' };
  const lines: DecodedLine[] = [];
  const st = STATUS[rsp.status] ?? `0x${hx(rsp.status)}`;
  if (rsp.status !== 0xa0) return { title, lines: [{ label: 'status', value: st }] };
  if (!rsp.ckOk) lines.push({ label: 'checksum', value: 'mismatch' });
  if (is('12 04 00')) lines.push(...ident(rsp.data));
  else if (is('12 05 04 00')) lines.push({ label: 'Stored faults', value: String(rsp.data[0] ?? 0) });
  else {
    const n = rsp.data[0] ?? 0;
    lines.push({ label: 'Entries in this reply', value: String(n) });
    for (let i = 0; i < n; i++) {
      const e = rsp.data.slice(1 + i * 10, 11 + i * 10);
      if (e.length === 10) lines.push(...faultEntry(e));
    }
  }
  return { title, lines };
}
