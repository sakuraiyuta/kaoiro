import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { deliveredFoldId } from "./history.js";

const CHUNK = 1 << 20;

/** Where the transcript ended when an instruction was pushed. */
export interface PushMark { readonly path: string; readonly offset: number }

export function markPush(path: string | undefined): PushMark | undefined {
  if (path === undefined) return undefined;
  try { return { path, offset: statSync(path).size }; } catch { return undefined; }
}

function names(row: Buffer, foldId: string): boolean {
  if (!row.includes(foldId)) return false;
  try { return deliveredFoldId(row.toString("utf8")) === foldId; } catch { return false; }
}

function search(fd: number, offset: number, foldId: string): boolean {
  const chunk = Buffer.allocUnsafe(CHUNK);
  let rest: Buffer[] = [];
  for (let position = offset; ;) {
    const size = readSync(fd, chunk, 0, CHUNK, position);
    if (size === 0) return names(Buffer.concat(rest), foldId);
    position += size;
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0 && end < size; end = chunk.indexOf(10, start)) {
      if (names(Buffer.concat([...rest, chunk.subarray(start, end)]), foldId)) return true;
      rest = []; start = end + 1;
    }
    rest.push(Buffer.from(chunk.subarray(start, size)));
  }
}

/** Whether the transcript shows that the CLI gave this push to the model. A
 *  closed host gets no prompt hook, but the CLI can still finish a short tool
 *  and read the push. False means "not known". Runs while the host ends, so it
 *  never throws and never waits for a writer. */
export function pushWasRead(foldId: string, mark: PushMark | undefined): boolean {
  if (mark === undefined) return false;
  try {
    const fd = openSync(mark.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return fstatSync(fd).isFile() && search(fd, mark.offset, foldId); } finally { closeSync(fd); }
  } catch { return false; }
}
