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
            self.assertIsNone(review.get(self.db,"issue-since-v2"))
            self.assertEqual(review.discover(self.db),1)
            self.assertEqual(review.discover(self.db),0)
            self.assertEqual(save.call_count,2)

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
