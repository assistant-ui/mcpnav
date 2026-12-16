#!/usr/bin/env node
import { processCliIo } from "toolport/cli";
import { runCli } from "./cli";
import { keychainSecrets } from "./keychain";
import { oauthStore } from "./oauth";
import { bookmarkStore } from "./store";

process.exitCode = await runCli(
  { store: bookmarkStore(), secrets: keychainSecrets(), oauth: oauthStore() },
  await processCliIo(),
);
