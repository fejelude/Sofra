import test from "node:test";
import assert from "node:assert/strict";
import { SharedConfigSync } from "../src/shared-config.js";

import { LevelStore } from "../src/level/store.js";
import { Settings } from "../src/settings.js";
import { copyConfig } from "../src/welcome/store.js";

test("reviewed welcome changes preserve template and randomized mode without rewriting legacy JSON", async (t) => {
  const id = "1540617362477162506";
  const levelStore = new LevelStore({ filePath: ":memory:", logger: console });
  await levelStore.init();
  t.after(() => levelStore.close());
  const shared = new SharedConfigSync({ levelStore });
  const legacy = { getGuildConfig: () => copyConfig({ enabled: false }) };
  const settings = new Settings({ legacy, shared });
  const before = settings.read(id, "welcome");
  const next = {
    ...before.value,
    enabled: true,
    channelId: "223456789012345678",
    randomMessages: false,
    messageTemplate: "Hello {user.mention} ♡",
  };
  settings.save(id, "welcome", before, next, id);
  assert.deepEqual(shared.snapshotSection(id, "welcome"), next);
  assert.equal(legacy.getGuildConfig().enabled, false);
});
