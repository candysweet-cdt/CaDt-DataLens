"""验收统计不将同名拒点计为任务成功，拒绝缺失或重复样本。"""
import unittest
from bench_model import model_summary


class SummaryTest(unittest.TestCase):
    def test_scenarios(self):
        rows = [dict(variant="go", run=0, scenario=s, success=s!="S3", clicks=[], refused=0,
                     unexpected_clicks=False, rounds=2, total_s=1, mcp_s=.125)
                for s in ("S1", "S2", "S3", "S4")]
        report = model_summary(rows, 1)
        self.assertTrue(report["complete"])
        self.assertEqual(report["go"]["passed"], 3)
        self.assertEqual(report["go"]["no_click"], 1)
        self.assertEqual(report["go"]["mcp_ms"]["p50"], 125)
        self.assertNotIn("python", report)
        # 变体名写错的样本不算数。
        mislabeled = [dict(r, variant="python") if i == 0 else r for i, r in enumerate(rows)]
        self.assertFalse(model_summary(mislabeled, 1)["complete"])
        self.assertFalse(model_summary(rows[:-1], 1)["complete"])
        rows[-2].update(clicks=["dup0"], unexpected_clicks=True)
        report = model_summary(rows, 1)
        self.assertEqual(report["go"]["no_click"], 0)
        self.assertEqual(report["go"]["wrong_click_tasks"], 1)


if __name__ == "__main__":
    unittest.main()
