import { readFileSync } from "node:fs";
import { hasCapacity } from "../src/capacity.ts";
import { parseOrder, orderFor, chooseByOrder, isAlive } from "../src/route.ts";

// Input is a trusted, local snapshot. Output is advisory and does not contact the board.
try {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const now = Date.now();
  const order = parseOrder(input.order);
  if (!order || typeof input.project !== "string" || !input.project || typeof input.request !== "string" ||
    !input.request || !["local", "any"].includes(input.scope) || typeof input.paused !== "boolean") {
    throw new Error("invalid snapshot");
  }
  const targets = orderFor(order, input.project, { [input.project]: input.scope });
  const decision = chooseByOrder(targets, target => !input.paused &&
    isAlive(target, input.seen ?? {}, now, false) && input.seen[target] <= now &&
    hasCapacity(input.capacity?.[target], input.project, target, input.request, now));
  console.log(JSON.stringify({ preview: true, target: decision.to, rank: decision.rank }));
} catch {
  process.stderr.write("Invalid resource snapshot\n");
  process.exitCode = 2;
}
