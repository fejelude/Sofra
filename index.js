import("./src/index.js").catch(() => {
  console.error("[Sofra] Startup stopped. Check operator settings, writer ownership and storage health.");
  process.exitCode = 1;
});
