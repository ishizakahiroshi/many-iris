"""Opt-in acceptance test for a disposable Iris card using two native Codex sessions."""

import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import threading
import time


ACTOR = "local-codex-chat"
PROGRESS = "Codex acceptance test: reconnected and resumed the original request."


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class Client:
    def __init__(self, process):
        self.process = process
        self.messages = queue.Queue()
        self.sequence = 0
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            for line in self.process.stdout:
                self.messages.put(json.loads(line))
        finally:
            self.messages.put(None)

    def send(self, message):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.process.stdin.flush()

    def rpc(self, method, params, *, discard_reply=False):
        self.sequence += 1
        self.send({"id": self.sequence, "method": method, "params": params})
        if discard_reply:
            return
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            msg = self.messages.get(timeout=max(0.01, deadline - time.monotonic()))
            require(msg is not None, "Codex exited before replying")
            require("method" not in msg or "id" not in msg, "Codex requested interactive input")
            if msg.get("id") == self.sequence:
                require("result" in msg, f"Codex rejected {method}")
                return msg["result"]
        raise TimeoutError(method)

    def call(self, server, tool, args, *, discard_reply=False):
        reply = self.rpc("mcpServer/tool/call", {
            "threadId": self.thread, "server": server, "tool": tool, "arguments": args
        }, discard_reply=discard_reply)
        if not discard_reply:
            data = reply.get("structuredContent")
            if data is None:
                data = json.loads(reply["content"][0]["text"])
            return data


@contextmanager
def session():
    binary = shutil.which("codex")
    require(binary, "codex is required on PATH")
    process = subprocess.Popen(
        [binary, "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
    )
    try:
        client = Client(process)
        client.rpc("initialize", {
            "clientInfo": {"name": "iris-acceptance", "version": "1"},
            "capabilities": {"experimentalApi": True},
        })
        client.send({"method": "initialized"})
        client.thread = client.rpc("thread/start", {
            "ephemeral": True, "cwd": str(Path.cwd()),
        })["thread"]["id"]
        yield client
    finally:
        process.stdin.close()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def snapshot(client, opts, since=0):
    events = []
    while True:
        page = client.call(opts.reader_server, opts.reader_tool, {"project": opts.project, "since_seq": since})
        require(page.get("ok"), "Independent board read failed")
        events.extend(e for e in page["events"] if e["item_id"] == opts.item)
        cursor = page["next_since_seq"]
        if not page["events_truncated"]:
            card = next((i for i in page["items"] if i["item_id"] == opts.item and i["project"] == opts.project), None)
            require(card, "Test card missing from the observer's project")
            return card, events, cursor
        require(cursor > since, "Board event cursor did not advance")
        since = cursor


def inventory(client, opts):
    work = client.call(opts.server, "board_my_work", {})
    require(work.get("actor") == ACTOR and work.get("project") == opts.project, "Unexpected actor or project")
    require(not work["paused"], "Board is paused")
    return work


def run(opts):
    with session() as first:
        work = inventory(first, opts)
        card, _, baseline = snapshot(first, opts)
        require(card["state"] == "planned" and not card.get("handoff"), "Specify a fresh, unassigned test card")
        require(any(i["item_id"] == opts.item for i in work["available"]), "Card unavailable to this actor")
        claim = {"item_id": opts.item, "attempt_id": work["new_attempt_id"]}
        # Keep only the attempt. Observe acceptance independently and drop the original tool reply.
        first.call(opts.server, "board_claim_item", claim, discard_reply=True)
        deadline = time.monotonic() + 30
        while True:
            card, _, _ = snapshot(first, opts, baseline)
            handoff = card.get("handoff") or {}
            if handoff.get("state") == "accepted":
                break
            require(time.monotonic() < deadline, "No accepted handoff observed before disconnect")
            time.sleep(0.15)
        require(handoff["accepted_by"] == ACTOR, "Another actor claimed the card")

    with session() as second:
        work = inventory(second, opts)
        resumed = second.call(opts.server, "board_claim_item", claim)
        require(resumed.get("ok") and resumed.get("changed") is False, "Original attempt did not resume")
        run_id = resumed["handoff"]["request_id"]
        generation = resumed["handoff"]["generation"]
        require((run_id, generation) == (handoff["request_id"], handoff["generation"]), "Request or generation changed")
        competitor = second.call(opts.server, "board_claim_item", {**claim, "attempt_id": work["new_attempt_id"]})
        require(competitor.get("error", {}).get("code") == "HANDOFF_CONFLICT", "Second attempt was not fenced")
        run_args = {**claim, "request_id": run_id, "generation": generation}
        progress = second.call(opts.server, "board_progress_handoff", {**run_args, "kind": "note", "text": PROGRESS})
        require(progress.get("ok"), "Progress not accepted")
        done = second.call(opts.server, "board_complete_handoff", {**run_args, "outcome": "done", "text": opts.result})
        require(done.get("ok"), "Completion not accepted")

        card, events, _ = snapshot(second, opts, baseline)
        final = card.get("handoff") or {}
        require(card["state"] == "done" and final.get("state") == "completed" and
                (final["accepted_by"], final["request_id"], final["generation"]) == (ACTOR, run_id, generation),
                "Final board identity or state differs")
        for kind, text in [("note", f"accepted {run_id}"), ("state_change", "planned -> in_progress"),
                           ("note", PROGRESS), ("note", opts.result), ("state_change", "in_progress -> done")]:
            matches = [e for e in events if e["kind"] == kind and e["text"] == text]
            require(len(matches) == 1 and matches[0]["actor"] == ACTOR, "Wrong count or actor for " + kind)
        print(f"PASS {opts.item}: {run_id}, generation {generation}; 1 start, 1 progress, 1 result, 1 completion")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="Registered trial project")
    parser.add_argument("--item", required=True, help="Fresh, disposable, unassigned card to complete")
    parser.add_argument("--result", required=True, help="Result text to write and verify on the original card")
    parser.add_argument("--server", default="iris-self", help="Registered interactive Codex MCP server")
    parser.add_argument("--reader-server", required=True, help="Registered observer MCP server exposing board_list")
    parser.add_argument("--reader-tool", default="board_list")
    options = parser.parse_args()
    # Match the visible-text rules used by board_complete_handoff before claiming the card.
    forbidden = r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]"
    if not options.result.strip() or len(options.result) > 2000 or re.search(forbidden, options.result):
        parser.error("Supply 1 to 2000 characters of visible result text")
    if options.result == PROGRESS:
        parser.error("Use different text for the result and the progress note")
    try:
        run(options)
    except (OSError, RuntimeError, ValueError, KeyError, IndexError, TimeoutError, queue.Empty) as error:
        sys.exit(f"FAIL: {error}" if str(error) else "FAIL: Codex response timed out")
