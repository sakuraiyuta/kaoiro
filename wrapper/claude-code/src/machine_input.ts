import { randomUUID } from "node:crypto";

// "kaoiro" in ASCII, where a v4 UUID has its first 48 random bits.
const MARK = "6b616f69-726f-4";

/** A UUID for an input that the wrapper wrote itself. The CLI keeps it as the
 *  `uuid` of the transcript row, so a restore can tell the row from an
 *  operator instruction. Each call returns a new value: the CLI answers a
 *  repeated UUID with no result. */
export function machineInputUuid(): ReturnType<typeof randomUUID> {
  return `${MARK}${randomUUID().slice(MARK.length)}` as ReturnType<typeof randomUUID>;
}

/** The mark shows origin for display only; it proves nothing about a sender. */
export function hasMachineInputMark(uuid: unknown): boolean {
  return typeof uuid === "string" && uuid.startsWith(MARK);
}
