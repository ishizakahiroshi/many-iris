import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
export function fixtureMode(env) {
  const mode = env.PICKER_CORE_FIXTURE_MODE ?? "capture";
  if (mode !== "capture" && mode !== "process") throw new Error("unknown Core fixture mode");
  return mode;
}
export function verifiedFixtureBinary(env) {
  if (!env.PICKER_CORE_BINARY || !isAbsolute(env.PICKER_CORE_BINARY) || !/^[a-f0-9]{64}$/.test(env.PICKER_CORE_SHA256 ?? "")) {
    throw new Error("unconfigured");
  }
  const binary = realpathSync(env.PICKER_CORE_BINARY);
  const file = statSync(binary);
  if (!file.isFile() || file.size > 64 * 1024 * 1024 ||
      createHash("sha256").update(readFileSync(binary)).digest("hex") !== env.PICKER_CORE_SHA256) {
    throw new Error("unverified");
  }
  return binary;
}
