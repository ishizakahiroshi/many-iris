import os
import sqlite3
import unittest
from unittest.mock import patch
os.environ.setdefault("IRIS_REVIEW_REPO","example/test")
os.environ.setdefault("IRIS_REVIEW_BOARD","https://example.test")
import review

class NightlyTests(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(":memory:")
        self.db.execute("CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT NOT NULL)")

    def test_issue_cursor_retries_after_failed_delivery(self):
        issue={"number":5,"updated_at":"2026-02-02T02:00:00Z","html_url":"https://github.com/example/test/issues/5","title":"Revisit","state":"open","body":"sample"}
        with patch.object(review,"gh",return_value=[issue]), patch.object(review,"board",side_effect=[RuntimeError(),{},{}]) as save:
            with self.assertRaises(RuntimeError): review.discover(self.db)
            self.assertIsNone(review.get(self.db,"issue-since-v3"))
            self.assertEqual(review.discover(self.db),1)
            self.assertEqual(review.discover(self.db),0)
            self.assertEqual(save.call_count,2)

    def test_closing_evidence_and_missing_handoffs(self):
        source="https://github.com/"+review.REPO+"/issues/"
        row={"number":8,"html_url":source+"8","state_reason":"completed"}
        target={"html_url":source+"5","state":"open"}
        cases=[
            ("実装結果は #2、継続する運用確認は #5 からたどれます。","done",[source+"5"]),
            ("残作業はログ表示の修正。引き継ぎ先は #5。","done",[source+"5"]),
            ("完了した実装は #2、残作業は再試行の検証です。","missing",[]),
            ("残作業は #8 にあります。","missing",[]),
            ("残作業は other/test#5 に引き継ぎます。","done",[]),
            ("残作業はありません。","done",[]),
            ("残作業： なし。","done",[]),
            ("引き継ぎ先は未定です。","missing",[]),
            ("残作業は利用の機会があるまで凍結します。","done",[]),
        ]
        for note,kind,links in cases:
            with self.subTest(note=note), patch.object(review,"closing_note",return_value=(note,source+"8")), patch.object(review,"gh",return_value=target) as gh:
                outcome=review.classify_closure(row,{})
                self.assertEqual((outcome["kind"],outcome["targets"]),(kind,links))
                if links: gh.assert_called_once_with("/issues/5")
        with patch.object(review,"closing_note",return_value=("残作業は #5 に集約",source+"8")), patch.object(review,"gh",return_value={**target,"state":"closed","state_reason":"not_planned"}):
            self.assertEqual(review.classify_closure(row,{})["kind"],"missing")

    def test_latest_trusted_closing_note(self):
        source="https://github.com/"+review.REPO+"/pull/8"
        row={"number":8,"html_url":source,"closed_at":"2026-02-03T01:00:00Z","comments":3,"pull_request":{"merged_at":None}}
        note={"body":"引き継ぎは見送ります","author_association":"OWNER","html_url":source+"#issuecomment-1","created_at":row["closed_at"]}
        with patch.object(review,"gh",return_value=[note,{**note,"body":"> 残作業あり"},{**note,"author_association":"NONE","body":"未対応あり"}]):
            result=review.classify_closure(row,{})
            self.assertEqual((result["kind"],result["evidence"]),("frozen",note["html_url"]))

    def test_closed_discovery_requires_receipt_before_advancing_cursor(self):
        row={"number":8,"html_url":"https://github.com/"+review.REPO+"/issues/8","state":"closed","state_reason":"completed","updated_at":"2026-02-02T02:00:00Z","title":"Accepted","body":""}
        with patch.object(review,"gh",return_value=[row]), patch.object(review,"board",side_effect=[{},{"closureChecked":True}]):
            with self.assertRaises(RuntimeError): review.discover(self.db)
            self.assertIsNone(review.get(self.db,"source-v3:8"))
            self.assertEqual(review.discover(self.db),1)
            self.assertEqual(review.discover(self.db),0)

    def test_checkpoint_only_after_board_acknowledges(self):
        staged={"id":"git-"+"a"*40,"rev":0}
        review.put(self.db,"staged",staged)
        with patch.object(review,"board",side_effect=RuntimeError()):
            with self.assertRaises(RuntimeError): review.collect(self.db)
        self.assertEqual(review.get(self.db,"staged"),staged)
        self.assertIsNone(review.get(self.db,"head"))

    def test_model_delivery_retry_does_not_rebill(self):
        item={"id":"memo-test","title":"Question","body":"example","rev":1,"source":"","models":0}
        with patch.dict(os.environ,{"IRIS_REVIEW_ANTHROPIC_KEY":"fixture"},clear=True), patch.object(review,"model_review",return_value="answer") as model, patch.object(review,"board",side_effect=[RuntimeError(),{}]) as save:
            with self.assertRaises(RuntimeError): review.review(self.db,item)
            review.review(self.db,item)
            self.assertEqual(model.call_count,1)
            self.assertEqual(save.call_args.kwargs["models"],1)

    def test_gemini_only_receives_public_revision_after_pair_is_inconclusive(self):
        sha="c"*40
        public={"id":"git-"+sha,"title":"snapshot","body":"CI","rev":1,"models":0,"source":"https://github.com/"+review.REPO+"/commit/"+sha}
        with patch.dict(os.environ,{"IRIS_REVIEW_GEMINI_KEY":"fixture","IRIS_REVIEW_GEMINI_MODEL":"test"},clear=True), patch.object(review,"model_review",return_value="answer") as model, patch.object(review,"board"):
            review.review(self.db,{**public,"public_trial":0})
            review.review(self.db,{**public,"id":"memo-test","source":"","public_trial":1})
            self.assertEqual(model.call_count,0)
            review.review(self.db,{**public,"public_trial":1})
            self.assertEqual(model.call_count,1)

    def test_overlap_is_per_commit_and_ci_failure_changes_recommendation(self):
        self.assertEqual(review.detect_overlaps([("abc",["x","x"]),("def",["x"])]),[("x",["abc","def"])])
        self.assertIn("やる",review.machine_result({"id":"git-a","body":"終点のCI：test=failure"},""))

if __name__=="__main__": unittest.main()
