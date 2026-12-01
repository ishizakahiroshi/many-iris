import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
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
            # The wording of the 2026-11-28 recheck (docs/obsidian/report_skill_iris-nightly-review_2026-11-28.md).
            ("残作業は再試行の検証です（参考資料は #5）。","missing",[]),
            ("残作業は再試行の検証です（仕様書 https://example.org/manual 参照）。","missing",[]),
            ("残作業は再試行の検証です。\n#5 で対応します。","done",[source+"5"]),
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

    def test_withdrawn_remaining_work_is_not_a_candidate(self):
        source="https://github.com/"+review.REPO+"/issues/8"
        row={"number":8,"html_url":source,"closed_at":"2026-02-03T01:00:00Z","comments":2,"state_reason":"completed"}
        stated={"body":"残作業は再試行の検証です。","author_association":"OWNER","html_url":source+"#issuecomment-1","created_at":"2026-02-03T00:50:00Z"}
        withdrawn={**stated,"body":"この作業は不要になりました。","html_url":source+"#issuecomment-2","created_at":"2026-02-03T00:55:00Z"}
        with patch.object(review,"gh",return_value=[stated,withdrawn]):
            result=review.classify_closure(row,{})
        self.assertEqual((result["kind"],result["evidence"],result["targets"]),("done",withdrawn["html_url"],[]))

    def test_morning_count_moves_only_when_the_issue_check_finishes(self):
        calls=[]
        def board(op, **values):
            calls.append((op,values.get("outcome")))
            if op=="pending": return {"ok":True,"paused":False,"items":[]}
            if op=="ci_repos": return {"ok":True,"paused":False,"repos":[]}
            return {"ok":True}
        with tempfile.TemporaryDirectory() as home, patch.object(review,"ROOT",Path(home)), \
             patch.object(review.sqlite3,"connect",return_value=self.db), patch.object(review,"board",side_effect=board), \
             patch.object(review,"collect",return_value="公開変更 0件"), patch.object(sys,"argv",["review.py","--scheduled"]):
            with patch.object(review,"discover",return_value=0): review.main()
            with patch.object(review,"discover",side_effect=RuntimeError()): review.main()
        self.assertEqual([c for c in calls if c[0]=="checked"],[("checked","ok"),("checked","failed")])

    def test_a_failing_nightly_collection_does_not_hold_the_issue_check(self):
        # From 2026-11-30 JST a stuck nightly batch failed collect() every minute after 02:00, and the
        # Issue・PR check in the same pass never ran until the next 00:00.
        calls=[]
        def board(op, **values):
            calls.append((op,values.get("outcome")))
            if op=="pending": return {"ok":True,"paused":False,"items":[]}
            if op=="ci_repos": return {"ok":True,"paused":False,"repos":[]}
            return {"ok":True}
        night=review.dt.datetime(2026,12,1,18,0,tzinfo=review.dt.timezone.utc)  # 03:00 JST: the night is due
        review.put(self.db,"issue-since-v3","2026-12-01T00:00:00Z")
        with tempfile.TemporaryDirectory() as home, patch.object(review,"ROOT",Path(home)), \
             patch.object(review.sqlite3,"connect",return_value=self.db), patch.object(review,"board",side_effect=board), \
             patch.object(review,"utc_now",return_value=night), patch.object(review,"collect",side_effect=RuntimeError()), \
             patch.object(review,"discover",return_value=0) as discover, patch.object(sys,"argv",["review.py","--scheduled"]):
            self.assertEqual(review.main(),1)
            self.assertEqual(review.main(),1)
        self.assertEqual(discover.call_count,1,"the check keeps its own fifteen-minute turn, not every failing minute")
        self.assertEqual([c for c in calls if c[0]=="checked"],[("checked","ok")])

    def test_a_finished_night_records_the_commits_and_the_check_together(self):
        calls=[]
        def board(op, **values):
            calls.append((op,values.get("outcome") or values.get("detail")))
            if op=="pending": return {"ok":True,"paused":False,"items":[]}
            if op=="ci_repos": return {"ok":True,"paused":False,"repos":[]}
            return {"ok":True}
        night=review.dt.datetime(2026,12,1,18,0,tzinfo=review.dt.timezone.utc)  # 2026-12-02 03:00 JST
        review.put(self.db,"issue-since-v3","2026-12-01T00:00:00Z")  # what a real discover() leaves behind
        with tempfile.TemporaryDirectory() as home, patch.object(review,"ROOT",Path(home)), \
             patch.object(review.sqlite3,"connect",return_value=self.db), patch.object(review,"board",side_effect=board), \
             patch.object(review,"utc_now",return_value=night), patch.object(review,"collect",return_value="公開変更 3件を保存。終点 abc") as collect, \
             patch.object(review,"discover",return_value=2) as discover, patch.object(sys,"argv",["review.py","--scheduled"]):
            self.assertEqual(review.main(),0)
            self.assertEqual(review.main(),0)
        self.assertEqual((collect.call_count,discover.call_count),(1,1),"one night, then nothing is due within the turn")
        self.assertEqual(review.get(self.db,"night-date"),"2026-12-02")
        self.assertIn(("night","2026-12-02 公開変更 3件を保存。終点 abc ／ Issue・PR更新 2件"),calls)
        self.assertEqual([c for c in calls if c[0]=="checked"],[("checked","ok")])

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

    def test_nightly_batch_ends_at_the_branch_head_across_merged_branches(self):
        # 2026-12-01: two commits on branches merged later (7659e323, f9bf3a3e) were each the eighth of
        # the other's comparison, so a checkpoint at the eighth commit went back and forth every minute.
        start, head = "1"*40, "9"*40
        listed = [{"sha":str(n)*40,"commit":{"message":"change "+str(n)}} for n in range(2,9)] + [{"sha":"a"*40,"commit":{"message":"older branch"}}]
        def gh(path, repo=None):
            if path=="": return {"default_branch":"main"}
            if path=="/commits/main": return {"sha":head}
            if path.startswith("/compare/"):
                self.assertEqual(path,"/compare/"+start+"..."+head+"?per_page=8")
                return {"status":"ahead","total_commits":12,"commits":listed}
            if path.startswith("/commits/"): return {"files":[{"filename":"README.md"}]}
            if path.startswith("/actions/runs"): return {"workflow_runs":[]}
            raise AssertionError(path)
        sent=[]
        def board(op, **values):
            sent.append((op,values))
            return {"ok":True,"rev":1}
        review.put(self.db,"head",start)
        with patch.object(review,"gh",side_effect=gh), patch.object(review,"board",side_effect=board):
            review.collect(self.db)
        self.assertEqual(review.get(self.db,"head"),head)
        self.assertIs(review.get(self.db,"more-commits"),False)
        self.assertEqual(sent[0][1]["id"],"git-"+head)
        self.assertIn("12件",sent[0][1]["body"])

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

    def ci_fixture(self, receipts):
        repo="owner/demo"
        def run(id, workflow, **values):
            return {"id":id,"run_attempt":1,"workflow_id":workflow,"head_branch":"main","event":"push","status":"completed",
                    "conclusion":"failure","head_repository":{"full_name":"Owner/Demo"},"updated_at":"2026-12-01T00:20:00Z",**values}
        runs={"workflow_runs":[
            run(30,1,status="in_progress",conclusion=None),  # the newest run of workflow 1 is still running
            run(29,1),                                        # so its older failure waits
            run(28,2,run_attempt=2),                          # workflow 2's newest run failed: reported
            run(27,2,conclusion="success"),
            run(26,3,event="pull_request"),                   # a pull request's run is not the branch's
            run(22,7,event="issue_comment"),                  # nor one started by someone's comment
            run(25,4,head_repository={"full_name":"fork/demo"}),
            run(24,5,event="schedule",conclusion="success"),
            run(23,6,head_branch="feature"),
        ]}
        def gh(path, repo=None):
            self.assertEqual(repo,"owner/demo")
            return {"default_branch":"main"} if path=="" else runs
        sent=[]
        def board(op, **values):
            if op=="ci_repos": return {"ok":True,"paused":False,"repos":[repo]}
            self.assertEqual(op,"ci_failure")
            sent.append(values)
            return receipts.pop(0)
        return gh, board, sent

    def test_ci_failure_reports_the_newest_failed_run_of_each_workflow_once(self):
        gh, board, sent = self.ci_fixture([{"ok":True,"paused":False,"made":1}])
        with patch.object(review,"gh",side_effect=gh) as read, patch.object(review,"board",side_effect=board):
            self.assertEqual(review.ci_failures(self.db),1)
            at=int(review.dt.datetime(2026,12,1,0,20,tzinfo=review.dt.timezone.utc).timestamp()*1000)
            self.assertEqual(sent,[{"repo":"owner/demo","run_id":28,"attempt":2,"url":"https://github.com/owner/demo/actions/runs/28","at":at}])
            self.assertEqual(review.ci_failures(self.db),0)
            self.assertEqual(len(sent),1,"each run and attempt is reported once")
            self.assertEqual(read.call_count,3,"the default branch is read once a day")

    def test_ci_failure_is_reported_again_after_the_board_resumes(self):
        gh, board, sent = self.ci_fixture([{"ok":True,"paused":True,"made":0},{"ok":True,"paused":False,"made":1}])
        with patch.object(review,"gh",side_effect=gh), patch.object(review,"board",side_effect=board):
            self.assertEqual(review.ci_failures(self.db),0)
            self.assertEqual(review.ci_failures(self.db),1)
            self.assertEqual([values["run_id"] for values in sent],[28,28])

    def test_ci_failure_reads_nothing_while_stopped_and_refuses_a_strange_repository(self):
        with patch.object(review,"gh") as read, patch.object(review,"board",return_value={"ok":True,"paused":True,"repos":["owner/demo"]}):
            self.assertEqual(review.ci_failures(self.db),0)
            read.assert_not_called()
        for repo in ("owner/demo/extra","-owner/demo","owner","../demo"):
            with self.subTest(repo=repo), patch.object(review,"gh") as read, patch.object(review,"board",return_value={"ok":True,"paused":False,"repos":[repo]}):
                with self.assertRaises(ValueError): review.ci_failures(self.db)
                read.assert_not_called()

    def test_overlap_is_per_commit_and_ci_failure_changes_recommendation(self):
        self.assertEqual(review.detect_overlaps([("abc",["x","x"]),("def",["x"])]),[("x",["abc","def"])])
        self.assertIn("やる",review.machine_result({"id":"git-a","body":"終点のCI：test=failure"},""))

if __name__=="__main__": unittest.main()
