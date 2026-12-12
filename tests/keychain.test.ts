import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keychainSecrets } from "../src/keychain";

// A keychain file of its own, so the test never touches the login keychain.
describe.runIf(process.platform === "darwin")("keychain", () => {
  let dir: string;
  let keychain: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mcpnav-kc-"));
    keychain = join(dir, "test.keychain");
    execFileSync("/usr/bin/security", [
      "create-keychain",
      "-p",
      "test",
      keychain,
    ]);
  });
  afterEach(async () => {
    execFileSync("/usr/bin/security", ["delete-keychain", keychain]);
    await rm(dir, { recursive: true, force: true });
  });

  it("stores, reads and deletes a bookmark's headers, quotes and non-ASCII included", async () => {
    const secrets = keychainSecrets(keychain);
    const headers = { Authorization: `Bearer a"b'c\\d`, "X-Name": "Zoë 🍪" };
    expect(await secrets.get("sf")).toBeUndefined();
    await secrets.set("sf", headers);
    expect(await secrets.get("sf")).toEqual(headers);
    await secrets.set("sf", { Authorization: "Bearer new" });
    expect(await secrets.get("sf")).toEqual({ Authorization: "Bearer new" });
    await secrets.delete("sf");
    expect(await secrets.get("sf")).toBeUndefined();
    await secrets.delete("sf");
  });
});
