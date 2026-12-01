// Local operator input on stdin. Does not read the board or publish grants.
import {readFileSync} from "node:fs";
import { configFromEnv, makeExecutor } from "../src/main.mjs";
import { verifiedFixtureBinary } from "../src/fixture-binary.mjs";
import {openCapacity, initializeCapacity, reserve} from "../src/fixture-capacity.mjs";
const [action, file] = process.argv.slice(2);
let db;
try {
  if (!["init","reserve"].includes(action)) throw Error("invalid action");
  const input = JSON.parse(readFileSync(0, "utf8"));
  db = openCapacity(file, action === "init");
  if (action === "init") {
    initializeCapacity(db,input);
    console.log(JSON.stringify({initialized:true}));
  } else {
    const config = configFromEnv(process.env);
    if (input.project !== config.projects[0] || input.project !== process.env.PICKER_CORE_PROJECT || input.target !== config.writer ||
        config.executorKind !== "core-fixture" || config.capacityDb !== file || !makeExecutor(config).supportsCapacity) {
      throw Error("receiver not configured");
    }
    verifiedFixtureBinary(process.env);
    const proof = reserve(db,input);
    console.log(JSON.stringify(proof ?? {state:"hold"}));
    if (!proof) process.exitCode = 1;
  }
} catch {
  console.error("Invalid receiver policy, request, or database");
  process.exitCode = 2;
} finally { db?.close(); }
