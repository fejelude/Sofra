import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const files = ["index.js"];
for (const root of ["src", "scripts", "test"]) {
  for (const file of readdirSync(root, { recursive: true }))
    if (file.endsWith(".js")) files.push(join(root, file));
}
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (result.status !== 0) process.exit(1);
}
console.log("Syntax checked " + files.length + " files.");
