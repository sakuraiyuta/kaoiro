import "../../../scripts/test/fixtures/test-isolation.mjs";
import type { Envelope, WrapperConfig } from "@kaoiro/agent-common";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GrokHost } from "../src/host.js";

// The errors are those of Grok 2.0.21 with a provider that answered with the
// key it got (issue #1871). Nothing of the marked text may reach an operator.
const VENDOR = "VENDOR-TEXT fake-xai-key-for-tests-only";
const SIGN_IN = "Grok could not start: it needs a sign-in or a valid API key.";
const config: WrapperConfig = {
  agent_id: "grok-refused", persona: { id: "p", name: "P", sprite_set: "p" },
  display_name: "P", server_url: "ws://127.0.0.1:1/wrapper",
};
const hosts: GrokHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) { host.close(); await host.closed; }
});

function start(refuse: Record<string, object>, resumeSessionId?: string) {
  const envelopes: Envelope[] = [];
  const host = new GrokHost({ config, cwd: process.cwd(), personaPrompt: "",
    executable: fileURLToPath(new URL("fixtures/grok.mjs", import.meta.url)),
    env: { ...process.env, KAOIRO_TEST_GROK_REFUSE: JSON.stringify(refuse) },
    ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
    send: e => { envelopes.push(e); }, decidePermission: async () => ({ allow: false }) });
  hosts.push(host);
  return { host, envelopes, run: host.run().then(() => undefined, (error: Error) => error) };
}
const logs = (envelopes: Envelope[]) => envelopes.filter(e => e.type === "log")
  .map(e => (e.payload as { text?: string }).text);

describe("a launch that Grok refuses", () => {
  const refused = { code: -32000, message: "Authentication required", data: VENDOR };
  it.each([
    ["a new session", "session/new", undefined, refused, SIGN_IN],
    ["a resumed session", "session/resume", "stored", refused, SIGN_IN],
    ["a session that it cannot resume", "session/resume", "stored",
      { ...refused, code: -32603 }, "grok could not resume the session"],
    ["another message", "session/new", undefined, { ...refused, message: "Authentication" }, undefined],
    ["another code", "session/new", undefined, { ...refused, code: -32603 }, undefined],
  ] as const)("names a missing sign-in, and nothing else: %s", async (_name, method, resume, error, text) => {
    const { envelopes, run } = start({ [method]: error }, resume);
    const failure = await run;
    // The entry point prints this message on standard error.
    if (text) expect(failure?.message).toBe(text);
    else expect(failure?.constructor.name).not.toBe("GrokLaunchError");
    expect(logs(envelopes)).toEqual(text ? [text] : []);
    expect(JSON.stringify(envelopes)).not.toContain("VENDOR-TEXT");
  }, 20_000);
});

describe("a turn that the provider refuses", () => {
  const answered = (http_status: unknown) =>
    ({ code: -32603, message: "Internal error", data: { message: VENDOR, http_status } });
  it.each([
    [401, answered(401)], [402, answered(402)], [403, answered(403)],
    [429, { code: -32003, message: "Rate limited", data: VENDOR }],
    [undefined, answered(500)], [undefined, answered("401")], [undefined, answered(429)],
    [undefined, { code: -32603, message: "Internal error", data: VENDOR }],
    [undefined, { code: -32603, message: "Internal error" }],
  ])("shows the status %s and no text of the provider", async (status, error) => {
    const { host, envelopes } = start({ "session/prompt": error });
    await vi.waitFor(() => expect(host.state).toBe("waiting_input"), { timeout: 10_000 });
    await expect(host.send("hello")).rejects.toThrow();
    expect(envelopes.filter(e => e.type === "result").map(e => e.payload)).toEqual([{
      text: "", is_error: true, error_code: "grok_turn_failed",
      ...(status === undefined ? {} : { error_summary:
        `Grok's provider refused the request (HTTP ${status}). ` +
        "Check the sign-in or the API key, and the balance." }),
    }]);
    expect(JSON.stringify(envelopes)).not.toContain("VENDOR-TEXT");
  }, 20_000);
});
