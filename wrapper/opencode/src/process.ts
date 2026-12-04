import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { prepareEnvironment, type Settings } from "./settings.js";

export class OpenCodeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<void>;
  readonly #directory: string;
  #closing: Promise<void> | undefined;

  constructor(settings: Settings, cwd: string, persona: string) {
    this.#directory = mkdtempSync(join(tmpdir(), "kaoiro-opencode-"));
    try {
      const env = prepareEnvironment(settings, this.#directory, persona);
      this.child = spawn(settings.executable, ["acp"], {
        cwd, env, detached: true, stdio: "pipe",
      });
    } catch (cause) {
      rmSync(this.#directory, { recursive: true, force: true });
      throw cause;
    }
    this.child.stderr.resume();
    this.exited = new Promise((resolve, reject) => {
      this.child.once("error", () => reject(new Error("OpenCode spawn failed")));
      this.child.once("exit", () => resolve());
    });
  }

  #signal(signal: NodeJS.Signals | 0): boolean {
    const pid = this.child.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  close(): Promise<void> {
    return this.#closing ??= this.#stop();
  }

  async #stop(): Promise<void> {
    try {
      this.child.stdin.destroy();
      if (!this.#signal("SIGTERM")) return;
      const start = performance.now();
      while (this.#signal(0)) {
        const elapsed = performance.now() - start;
        if (elapsed >= 2_900) throw new Error("OpenCode stop unconfirmed");
        if (elapsed >= 1_000) this.#signal("SIGKILL");
        await delay(25);
      }
    } finally {
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      rmSync(this.#directory, { recursive: true, force: true });
    }
  }
}
