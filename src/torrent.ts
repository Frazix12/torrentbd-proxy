// src/torrent.ts
// Minimal bencode reader used to build magnet links from proxied .torrent bytes.
// Avoids pulling a dependency for a single well-defined use case.

import { createHash } from "node:crypto";

type BValue = string | bigint | BValue[] | Map<string, BValue>;

interface DecodeResult {
  value: BValue;
  next: number;
}

function decode(bytes: Uint8Array, pos: number): DecodeResult {
  const first = bytes[pos];
  if (first === 0x69) {
    // integer: i123e
    let end = pos + 1;
    while (end < bytes.length && bytes[end] !== 0x65) end++;
    if (end >= bytes.length) throw new Error("Malformed torrent: unterminated integer");
    const text = new TextDecoder().decode(bytes.subarray(pos + 1, end));
    return { value: BigInt(text), next: end + 1 };
  }
  if (first === 0x6c) {
    // list: l...e
    const list: BValue[] = [];
    let cursor = pos + 1;
    while (cursor < bytes.length && bytes[cursor] !== 0x65) {
      const item = decode(bytes, cursor);
      list.push(item.value);
      cursor = item.next;
    }
    if (cursor >= bytes.length) throw new Error("Malformed torrent: unterminated list");
    return { value: list, next: cursor + 1 };
  }
  if (first === 0x64) {
    // dict: d...e
    const dict = new Map<string, BValue>();
    let cursor = pos + 1;
    while (cursor < bytes.length && bytes[cursor] !== 0x65) {
      const key = decode(bytes, cursor);
      const value = decode(bytes, key.next);
      dict.set(String(key.value), value.value);
      cursor = value.next;
    }
    if (cursor >= bytes.length) throw new Error("Malformed torrent: unterminated dict");
    return { value: dict, next: cursor + 1 };
  }
  if (first >= 0x30 && first <= 0x39) {
    // byte string: 4:spam
    let colon = pos;
    while (colon < bytes.length && bytes[colon] !== 0x3a) colon++;
    if (colon >= bytes.length) throw new Error("Malformed torrent: bad string length");
    const length = Number(new TextDecoder().decode(bytes.subarray(pos, colon)));
    if (!Number.isSafeInteger(length) || length < 0 || colon + 1 + length > bytes.length) {
      throw new Error("Malformed torrent: invalid string length");
    }
    return {
      value: new TextDecoder().decode(bytes.subarray(colon + 1, colon + 1 + length)),
      next: colon + 1 + length,
    };
  }
  throw new Error("Malformed torrent: unexpected bencode token");
}

/** Extract the display name and info-hash (hex) from bencoded torrent bytes. */
export function parseTorrentInfo(bytes: Uint8Array): { name: string; infoHash: string } {
  if (bytes[0] !== 0x64) throw new Error("Malformed torrent: expected dictionary");
  let cursor = 1;
  let infoStart = -1;
  let infoEnd = -1;
  let name = "";
  while (cursor < bytes.length && bytes[cursor] !== 0x65) {
    const key = decode(bytes, cursor);
    const valueStart = key.next;
    const value = decode(bytes, valueStart);
    if (String(key.value) === "info") {
      infoStart = valueStart;
      infoEnd = value.next;
      const info = value.value;
      if (info instanceof Map && typeof info.get("name") === "string") {
        name = info.get("name") as string;
      }
    }
    cursor = value.next;
  }
  if (infoStart < 0 || infoEnd < 0) throw new Error("Malformed torrent: missing info dictionary");
  const hash = createHash("sha1").update(bytes.subarray(infoStart, infoEnd)).digest("hex").toUpperCase();
  return { name, infoHash: hash };
}

/** Build a magnet URI from torrent bytes (magnet:?xt=urn:btih:...). */
export function magnetFromTorrent(bytes: Uint8Array): string {
  const { name, infoHash } = parseTorrentInfo(bytes);
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name || "torrent")}`;
}
