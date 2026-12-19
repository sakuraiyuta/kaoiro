export const grokPins = {
  x64: {
    version: "2.0.21",
    url: "https://x.ai/cli/unified/agent-host-2.0.21-linux-x86_64",
    size: 332865880,
    sha256: "c2e1e0e9b2fdc73e22ca750b739661e937f235ae5813dd2c4549c350f55bc08a",
  },
  arm64: {
    version: "2.0.21",
    url: "https://x.ai/cli/unified/agent-host-2.0.21-linux-aarch64",
    size: 298811168,
    sha256: "8f2f086ffa707f7780f8633f0ef25257d963e41f353a768a0f079709180dc825",
  },
};

const antigravityRelease =
  "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.32/";

export const antigravityReleaseUrl =
  "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/tags/1.5.32";

export const antigravityPins = {
  x64: {
    version: "1.5.32",
    asset: "agy_cli_linux_x64.tar.gz",
    url: `${antigravityRelease}agy_cli_linux_x64.tar.gz`,
    size: 126349382,
    sha256: "e27ebe5049e0dd31d5d7340ac02375e15cacc892e879050343ad2446ffb35a5b",
  },
  arm64: {
    version: "1.5.32",
    asset: "agy_cli_linux_arm64.tar.gz",
    url: `${antigravityRelease}agy_cli_linux_arm64.tar.gz`,
    size: 115834273,
    sha256: "81645d3773b58e47a172b714110cc86ac98ff3533d60bd6169b736234817fa32",
  },
};
