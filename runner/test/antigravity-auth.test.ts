import "../../scripts/test/fixtures/test-isolation.mjs";
import { execFileSync } from "node:child_process";
import {
  accessSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityAuthProblem,
  parseAntigravityAuth,
  takeAntigravityEnv,
} from "../src/antigravity-auth.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, accessSync: vi.fn(fs.accessSync), openSync: vi.fn(fs.openSync),
    readFileSync: vi.fn(fs.readFileSync) };
});

describe("Antigravity credential markers", () => {
  let home: string;
  let file: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agy-auth-"));
    file = join(home, "credentials");
    writeFileSync(file, "test credential contents");
    env = { HOME: home, AGY_ADC_AUTH: "true", GOOGLE_APPLICATION_CREDENTIALS: file };
    vi.clearAllMocks();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const check = () => antigravityAuthProblem("google-cloud-adc", home, env);

  it("follows readable regular files without reading their contents", () => {
    const link = join(home, "link");
    symlinkSync(file, link);
    env.GOOGLE_APPLICATION_CREDENTIALS = "link";
    expect(check()).toBeNull();
    expect(accessSync).toHaveBeenCalledWith(link, expect.any(Number));
    expect(openSync).not.toHaveBeenCalled();
    expect(readFileSync).not.toHaveBeenCalled();
    closeSync(openSync(link, "r"));
    expect(openSync).toHaveBeenCalledWith(link, "r");
    readFileSync(link);
    expect(readFileSync).toHaveBeenCalledWith(link);
  });

  it.each(["misspelled", null, 73])(
    "refuses declaration %j even with usable ADC credentials", (value) => {
      expect(check()).toBeNull();
      const auth = parseAntigravityAuth(value);
      expect(auth).toBe("invalid");
      expect(antigravityAuthProblem(auth, home, env))
        .toBe("unsupported antigravity.auth declaration");
    },
  );

  it("resolves relative sources from the child cwd without collapsing symlinks", () => {
    mkdirSync(join(home, "other", "child"), { recursive: true });
    symlinkSync(join(home, "other", "child"), join(home, "link"));
    env.GOOGLE_APPLICATION_CREDENTIALS = "link/../credentials";
    expect(check()).not.toBeNull();
    writeFileSync(join(home, "other", "credentials"), "");
    expect(check()).toBeNull();
  });

  it("checks the default ADC file only when the explicit source is absent", () => {
    delete env.GOOGLE_APPLICATION_CREDENTIALS;
    expect(check()).not.toBeNull();
    const dir = join(home, ".config", "gcloud");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "application_default_credentials.json"), "");
    expect(check()).toBeNull();
    env.GOOGLE_APPLICATION_CREDENTIALS = "";
    expect(check()).not.toBeNull();
    env.GOOGLE_APPLICATION_CREDENTIALS = join(home, "missing");
    expect(check()).not.toBeNull();
  });

  it("refuses missing markers and unreadable or non-regular sources", () => {
    expect(antigravityAuthProblem(undefined, home, env)).not.toBeNull();
    for (const flag of ["false", "", "TRUE", undefined]) {
      expect(antigravityAuthProblem("google-cloud-adc", home,
        { ...env, AGY_ADC_AUTH: flag })).not.toBeNull();
    }
    expect(antigravityAuthProblem("google-cloud-adc", home,
      { ...env, HOME: undefined })).not.toBeNull();
    vi.mocked(accessSync).mockImplementationOnce(() => { throw new Error("EACCES"); });
    expect(check()).not.toBeNull();
    const broken = join(home, "broken");
    symlinkSync(join(home, "missing"), broken);
    for (const path of [broken, home]) {
      env.GOOGLE_APPLICATION_CREDENTIALS = path;
      expect(check()).not.toBeNull();
    }
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO and a socket", async () => {
    const fifo = join(home, "fifo");
    execFileSync("mkfifo", [fifo]);
    env.GOOGLE_APPLICATION_CREDENTIALS = fifo;
    expect(check()).not.toBeNull();
    const server = createServer();
    const sock = join(home, "sock");
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(sock, ok));
    try {
      env.GOOGLE_APPLICATION_CREDENTIALS = sock;
      expect(check()).not.toBeNull();
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("delegates personal login to the CLI and identifies conflicting settings", () => {
    const auth = parseAntigravityAuth("personal-sign-in");
    expect(auth).toBe("personal-sign-in");
    expect(antigravityAuthProblem(auth, home, {
      HOME: home, AGY_ADC_AUTH: "false", GOOGLE_APPLICATION_CREDENTIALS: "",
    })).toBeNull();
    for (const [name, value] of [
      ["AGY_ADC_AUTH", "true"], ["GOOGLE_APPLICATION_CREDENTIALS", file],
      ["GEMINI_API_KEY", "test-key"],
    ] as const) {
      expect(antigravityAuthProblem(auth, home, { HOME: home, [name]: value }))
        .toBe(`unset ${name}`);
    }
    expect(antigravityAuthProblem(auth, home, {})).toBe("HOME is missing");
  });

  it("accepts the sign-in declaration and refuses a key with either method", () => {
    expect(antigravityAuthProblem("google-cloud-sign-in", home,
      { HOME: home })).toBeNull();
    expect(antigravityAuthProblem("google-cloud-sign-in", home, env)).toBeNull();
    env.GEMINI_API_KEY = "fixture-marker-value";
    for (const method of ["google-cloud-sign-in", "google-cloud-adc"] as const) {
      const error = antigravityAuthProblem(method, home, env);
      expect(error).toContain("GEMINI_API_KEY");
      expect(error).not.toContain(env.GEMINI_API_KEY);
    }
  });

  it("extracts ADC variables, deletes them in place, and preserves absent/empty/present shapes", () => {
    const presentEnv: NodeJS.ProcessEnv = {
      HOME: home,
      AGY_ADC_AUTH: "true",
      GOOGLE_APPLICATION_CREDENTIALS: file,
    };
    expect(takeAntigravityEnv(presentEnv)).toEqual({
      AGY_ADC_AUTH: "true",
      GOOGLE_APPLICATION_CREDENTIALS: file,
    });
    expect(presentEnv).toEqual({ HOME: home });
    expect(Object.hasOwn(presentEnv, "AGY_ADC_AUTH")).toBe(false);
    expect(Object.hasOwn(presentEnv, "GOOGLE_APPLICATION_CREDENTIALS")).toBe(false);

    const emptyEnv: NodeJS.ProcessEnv = {
      HOME: home,
      AGY_ADC_AUTH: "",
      GOOGLE_APPLICATION_CREDENTIALS: "",
    };
    expect(takeAntigravityEnv(emptyEnv)).toEqual({
      AGY_ADC_AUTH: "",
      GOOGLE_APPLICATION_CREDENTIALS: "",
    });
    expect(emptyEnv).toEqual({ HOME: home });

    const absentEnv: NodeJS.ProcessEnv = { HOME: home };
    const absentSaved = takeAntigravityEnv(absentEnv);
    expect(absentSaved).toEqual({});
    expect(Object.hasOwn(absentSaved, "AGY_ADC_AUTH")).toBe(false);
    expect(Object.hasOwn(absentSaved, "GOOGLE_APPLICATION_CREDENTIALS")).toBe(false);
    expect(absentEnv).toEqual({ HOME: home });
  });

  it("validates gemini-api-key via 0600 regular file metadata and rejects conflicting envs or other methods with apiKeyFile", async () => {
    const fs = await import("node:fs");
    const openSpy = vi.spyOn(fs, "openSync");
    const readSpy = vi.spyOn(fs, "readFileSync");
    const auth = parseAntigravityAuth("gemini-api-key");
    expect(auth).toBe("gemini-api-key");

    const keyDir = mkdtempSync(join(tmpdir(), "kaoiro-auth-key-"));
    try {
      const keyFile = join(keyDir, "api.key");
      writeFileSync(keyFile, "dummy-secret-marker\n");
      fs.chmodSync(keyFile, 0o600);

      expect(antigravityAuthProblem(auth, home, { HOME: home }, keyFile)).toBeNull();
      expect(openSpy).not.toHaveBeenCalled();
      expect(readSpy).not.toHaveBeenCalled();

      expect(antigravityAuthProblem(auth, home, { HOME: home })).toBe(
        "set antigravity.api_key_file",
      );
      for (const badPath of ["", "relative/key", "/tmp/bad\0key"]) {
        expect(antigravityAuthProblem(auth, home, { HOME: home }, badPath)).toContain(
          "non-empty absolute path",
        );
      }

      const envErr = antigravityAuthProblem(
        auth,
        home,
        { HOME: home, GEMINI_API_KEY: "dummy-env-secret" },
        keyFile,
      );
      expect(envErr).toBe("unset GEMINI_API_KEY (use antigravity.api_key_file instead)");
      expect(envErr).not.toContain("dummy-env-secret");
      expect(
        antigravityAuthProblem(auth, home, { HOME: home, AGY_ADC_AUTH: "true" }, keyFile),
      ).toBe("unset AGY_ADC_AUTH");
      expect(
        antigravityAuthProblem(
          auth,
          home,
          { HOME: home, GOOGLE_APPLICATION_CREDENTIALS: file },
          keyFile,
        ),
      ).toBe("unset GOOGLE_APPLICATION_CREDENTIALS");
      expect(antigravityAuthProblem(auth, home, {}, keyFile)).toBe("HOME is missing");

      fs.chmodSync(keyFile, 0o644);
      expect(antigravityAuthProblem(auth, home, { HOME: home }, keyFile)).toContain(
        "0600",
      );
      fs.chmodSync(keyFile, 0o640);
      expect(antigravityAuthProblem(auth, home, { HOME: home }, keyFile)).toContain(
        "0600",
      );
      fs.chmodSync(keyFile, 0o600);

      const link = join(keyDir, "link.key");
      fs.symlinkSync(keyFile, link);
      expect(antigravityAuthProblem(auth, home, { HOME: home }, link)).toContain(
        "regular file",
      );

      const sub = join(keyDir, "dir");
      fs.mkdirSync(sub, { mode: 0o700 });
      expect(antigravityAuthProblem(auth, home, { HOME: home }, sub)).toContain(
        "regular file",
      );

      writeFileSync(keyFile, "");
      expect(antigravityAuthProblem(auth, home, { HOME: home }, keyFile)).toContain(
        "non-empty",
      );
      writeFileSync(keyFile, "x".repeat(4097));
      expect(antigravityAuthProblem(auth, home, { HOME: home }, keyFile)).toContain(
        "4096",
      );

      writeFileSync(keyFile, "valid-size\n");
      fs.chmodSync(keyFile, 0o600);
      for (const other of [
        "personal-sign-in",
        "google-cloud-sign-in",
        "google-cloud-adc",
      ] as const) {
        expect(antigravityAuthProblem(other, home, env, keyFile)).toBe(
          "unset antigravity.api_key_file",
        );
      }
    } finally {
      openSpy.mockRestore();
      readSpy.mockRestore();
      rmSync(keyDir, { recursive: true, force: true });
    }
  });
});
