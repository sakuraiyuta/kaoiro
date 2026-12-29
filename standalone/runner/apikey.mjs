// The API keys that kaoiro keeps itself: Gemini's for Antigravity (issue
// #1781) and xAI's for Grok (issue #1871). Each lives only in one private file
// under the runner's HOME. The runner configuration and the setup record can
// name the file, never the value.
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync,
  readdirSync, readFileSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { antigravityMethods } from "./engines.mjs";

const names = {
  antigravity: "antigravity-gemini-api-key", grok: "grok-api-key",
};
// The wrappers' readers (api_key.ts of antigravity and grok) have the same
// limit, so a file that setup accepts is one that the wrapper can read.
export const maxBytes = 4096;
// The line in the setup record that completes key mode.
export const keyRecord = antigravityMethods["gemini-api-key"];

export const keyPath = (home, id = "antigravity") => join(home, names[id]);
const tempPrefix = id => "." + names[id] + ".";

const owned = stat => stat.isFile() && stat.nlink === 1 &&
  stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600;

// "absent", "file", or "unsafe" for anything kaoiro must not touch.
export function inspect(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "absent";
  return owned(stat) ? "file" : "unsafe";
}

// Whether one entered line is a key that setup accepts. The line has no CR
// or LF, which end it.
export function acceptable(bytes) {
  return bytes.length >= 1 && bytes.length <= maxBytes &&
    !bytes.includes(0) && bytes.toString("utf8").trim() !== "";
}

// Whether the saved file is one the wrapper reads as a key. It opens the
// file without following a link and never returns or prints the value.
export function usable(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW |
      constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!owned(stat) || stat.size < 1 || stat.size > maxBytes) return false;
    const raw = readFileSync(fd, "utf8");
    // The same rules as the wrapper's reader.
    const line = raw.replace(/^[\r\n]+|[\r\n]+$/g, "");
    return !raw.includes("\0") && line.trim() !== "" &&
      !/[\r\n]/.test(line);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Temporary files that an interrupted save left behind. Names only.
export function leftovers(home, id = "antigravity") {
  return readdirSync(home).filter(entry => entry.startsWith(tempPrefix(id)))
    .map(entry => join(home, entry));
}

export class UnsafeKeyFile extends Error {}

// Write a complete private copy, then rename it over the saved key. A
// failure leaves the previous key as it was.
export function publish(home, bytes, id = "antigravity") {
  const path = keyPath(home, id);
  if (inspect(path) === "unsafe") throw new UnsafeKeyFile(path);
  const temp = join(home, tempPrefix(id) + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  let open = true;
  try {
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written);
    }
    fsyncSync(fd);
    open = false;
    closeSync(fd);
    renameSync(temp, path);
  } catch (error) {
    if (open) closeSync(fd);
    unlinkSync(temp);
    throw error;
  }
}

// Unlink only. Other copies, such as backups, stay where they are.
export function remove(home, id = "antigravity") {
  const path = keyPath(home, id);
  const found = inspect(path);
  if (found === "unsafe") throw new UnsafeKeyFile(path);
  if (found === "file") unlinkSync(path);
}

const backspace = [0x08, 0x7f];
const yes = 0x79;
const no = 0x6e;

// Read a key from the terminal with echo off and save nothing until the
// user confirms it (issue #1781). Input is read as lines that end at CR or
// LF, never by where one read of the terminal ends, and empty lines are
// ignored. After the key line the next non-empty line must be exactly "y";
// any other line rejects the key. After a rejection, still hidden, "y"
// asks for the key again and "n" stops. `prompts` holds the texts printed
// at each of these points. The result is "line" with the bytes, "stop",
// "interrupt" or "eof". The terminal mode is restored before the promise
// settles, and on a signal before exit; the rest of the read that held the
// last line is dropped, so a LF that came with its CR is never passed on.
export function readHidden(prompts, input = process.stdin,
  output = process.stdout) {
  return new Promise(resolve => {
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    // Bytes past the limit are counted, so that Backspace removes them first.
    let dropped = 0;
    let state = "key";
    let candidate;
    const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
    const onSignal = signal => {
      cleanup();
      process.exit(signals[signal]);
    };
    function cleanup() {
      input.off("data", onData);
      input.off("end", onEnd);
      for (const signal of Object.keys(signals)) {
        process.off(signal, onSignal);
      }
      input.setRawMode(false);
      input.pause();
    }
    function forget() {
      bytes.fill(0);
      if (candidate) candidate.fill(0);
      candidate = undefined;
    }
    function finish(result) {
      cleanup();
      forget();
      resolve(result);
    }
    function onEnd() {
      finish({ status: "eof" });
    }
    function say(text) {
      output.write("\r\n" + text);
    }
    function reject() {
      forget();
      state = "rejected";
      say(prompts.invalid + "\r\n" + prompts.retry);
    }
    // One complete line, without its CR or LF. True when reading ends.
    function line() {
      const empty = size === 0 && dropped === 0;
      const only = byte => size === 1 && dropped === 0 && bytes[0] === byte;
      if (empty) return false;
      if (state === "key") {
        const entered = Buffer.from(bytes.subarray(0, size));
        if (!acceptable(entered)) {
          entered.fill(0);
          reject();
          return false;
        }
        candidate = entered;
        state = "confirm";
        say(prompts.confirm);
        return false;
      }
      if (state === "confirm") {
        if (!only(yes)) {
          reject();
          return false;
        }
        const saved = candidate;
        candidate = undefined;
        finish({ status: "line", bytes: saved });
        return true;
      }
      if (only(no)) {
        finish({ status: "stop" });
        return true;
      }
      if (only(yes)) {
        state = "key";
        say(prompts.key);
      }
      return false;
    }
    function onData(data) {
      for (let index = 0; index < data.length; index += 1) {
        const byte = data[index];
        if (byte === 0x03) return finish({ status: "interrupt" });
        if (byte === 0x04) return finish({ status: "eof" });
        if (byte === 0x0d || byte === 0x0a) {
          const ended = line();
          bytes.fill(0);
          size = 0;
          dropped = 0;
          if (ended) return;
        } else if (backspace.includes(byte) && dropped) {
          dropped -= 1;
        } else if (backspace.includes(byte)) {
          // Drop the last character, with its UTF-8 continuation bytes.
          while (size > 0 && (bytes[size - 1] & 0xc0) === 0x80) size -= 1;
          if (size > 0) size -= 1;
        } else if (size <= maxBytes) {
          bytes[size] = byte;
          size += 1;
        } else {
          dropped += 1;
        }
      }
    }
    for (const signal of Object.keys(signals)) process.on(signal, onSignal);
    input.setRawMode(true);
    input.on("data", onData);
    input.once("end", onEnd);
    input.resume();
  });
}
