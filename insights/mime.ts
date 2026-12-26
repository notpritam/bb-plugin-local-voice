/** What the sound itself says it is. bb's phone app calls every file MP4, also one its page recorded as WebM. */
export function actualMime(data: Uint8Array, claimed: string): string {
  const starts = (at: number, ...bytes: number[]) => bytes.every((byte, i) => data[at + i] === byte);
  const found = starts(0, 0x1a, 0x45, 0xdf, 0xa3) ? "webm" : starts(4, 0x66, 0x74, 0x79, 0x70) ? "mp4" : starts(0, 0x4f, 0x67, 0x67, 0x53) ? "ogg" : null;
  return found === null || claimed.includes(found) ? claimed : `audio/${found}`;
}

/** The file extension for a recording's MIME type. */
export function extensionOf(mime: string): string {
  return mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";
}
