import { fork } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync, existsSync, readFileSync, writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

if (process.argv[2] === "worker") {
  process.on("SIGTERM", () => process.exit(0));
  process.send("ready");
  setTimeout(() => process.exit(1), 12_000);
} else {
  const launch = JSON.parse(readFileSync(process.argv.at(-1), "utf8"));
  const id = launch.agent_id;
  const worker = fork(new URL(import.meta.url), ["worker"]);
  const exited = once(worker, "exit");
  let stopping = false;
  const watchdog = setTimeout(() => worker.kill("SIGTERM"), 10_000);
  process.on("SIGTERM", () => {
    appendFileSync(id + ".term", "TERM\n");
    if (stopping) return;
    stopping = true;
    void (async () => {
      while (!existsSync(id + ".release")) await delay(10);
      worker.kill("SIGTERM");
    })();
  });
  await once(worker, "message");
  writeFileSync(id + ".ready", "");
  const [code] = await exited;
  clearTimeout(watchdog);
  writeFileSync(id + ".cleanup", "");
  process.exit(code === 0 ? 0 : 1);
}
