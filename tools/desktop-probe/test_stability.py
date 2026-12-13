"""长测的部分快照回归。全程不触发桌面调用。"""
import unittest
from unittest.mock import Mock, patch
from probe_stability import e2e, read_frame


class FrameTest(unittest.TestCase):
    @patch("probe_stability.time.sleep")
    def test_reacquire(self, sleep):
        server = Mock()
        server.call.side_effect = [e2e.CallResult(3, False, "<window truncated=unavailable>", []),
                                   e2e.CallResult(4, False, "snapshot_id=18\n", [])]
        partial = []
        frame, index = read_frame(server, {}, partial.append)
        self.assertEqual((frame.elapsed, index, partial), (7, 18, ["unavailable"]))
        sleep.assert_called_once()

    @patch("probe_stability.time.sleep")
    def test_no_stale_index(self, _):
        for text, count in [("button snapshot_id=1", 1), ("<window truncated=budget>", 3)]:
            server = Mock()
            server.call.return_value = e2e.CallResult(1, False, text, [])
            with self.assertRaises(RuntimeError):
                read_frame(server, {}, lambda _: None)
            self.assertEqual(server.call.call_count, count)


if __name__ == "__main__":
    unittest.main()
