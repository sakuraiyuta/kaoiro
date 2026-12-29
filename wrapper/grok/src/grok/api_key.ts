import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isStandaloneTrial } from "@kaoiro/agent-common";
import { GrokLaunchError } from "./errors.js";

/** The environment for a Grok process that opens a session or lists models.
 *  Grok takes an API key only from its environment, so in the standalone trial
 *  a copy of `env` gets the key from the file that the trial's start names
 *  (issue #1871). Nothing else gets the key, and outside the trial `env` comes
 *  back as it is. */
export function withTrialApiKey(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = env.KAOIRO_GROK_API_KEY_FILE;
  if (!isStandaloneTrial(env) || !file) return env;
  let fd: number | undefined;
  try {
    // The same rules as standalone/runner/apikey.mjs, which wrote the file.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() &&
        (stat.mode & 0o777) === 0o600 && stat.size <= 4096) {
      const key = readFileSync(fd, "utf8").replace(/^[\r\n]+|[\r\n]+$/g, "");
      if (key.trim() !== "" && !/[\0\r\n]/.test(key)) return { ...env, XAI_API_KEY: key };
    }
  } catch {
    // The reason could name the path. The message below is enough.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  throw new GrokLaunchError(
    "Grok could not start: the saved API key cannot be used. Run setup again.");
}
