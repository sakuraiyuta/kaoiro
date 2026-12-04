import { CliUsageError, recoveryExitCode } from "@kaoiro/wrapper-core";
import { runOpenCodeCli } from "./cli.js";

void runOpenCodeCli(process.argv.slice(2)).catch((error: unknown) => {
  process.exitCode = error instanceof CliUsageError ? 64 : recoveryExitCode(error);
  process.stderr.write("kaoiro OpenCode wrapper failed\n");
});
