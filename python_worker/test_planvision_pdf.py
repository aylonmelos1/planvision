import unittest

from python_worker.planvision_pdf import TextSpan, make_exclusions


class MakeExclusionsTests(unittest.TestCase):
    def test_layout_positions_do_not_remove_regions_before_content_segmentation(self):
        spans = [
            TextSpan("LEGENDA", left=90, top=820, width=80, height=20),
            TextSpan("S9", left=930, top=870, width=25, height=15),
            TextSpan("PROJETO", left=930, top=960, width=60, height=15),
            TextSpan("KITCHEN", left=100, top=300, width=75, height=20, color="rapidocr"),
        ]

        exclusions, legend_spans = make_exclusions(spans, width=1000, height=1000)

        self.assertEqual(exclusions, [])
        self.assertEqual(legend_spans, [])


if __name__ == "__main__":
    unittest.main()
