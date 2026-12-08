import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pandas as pd

from . import train


class CellGridTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_data_dir = train.DATA_DIR
        train.DATA_DIR = Path(self.temp_dir.name)
        boundary = {
            "type": "Polygon",
            "coordinates": [[[22.36, 41.24], [22.46, 41.24], [22.46, 41.34],
                             [22.36, 41.34], [22.36, 41.24]]],
        }
        (train.DATA_DIR / "bulgaria_boundary.geojson").write_text(json.dumps(boundary))

    def tearDown(self):
        train.DATA_DIR = self.original_data_dir
        self.temp_dir.cleanup()

    def test_grid_generates_one_cell_for_small_boundary(self):
        """build_cell_grid() без аргументи; малка граница → 1 клетка."""
        cells = train.build_cell_grid()
        self.assertEqual(len(cells), 1)
        self.assertAlmostEqual(cells[0]["lat"], 41.29, places=2)
        self.assertAlmostEqual(cells[0]["lon"], 22.41, places=2)

    def test_assign_veg_type_without_clc_defaults_to_4(self):
        """Без clc2018_bgr.geojson всички клетки получават veg_type=4."""
        cells = train.build_cell_grid()
        cells = train.assign_veg_type(cells)
        self.assertEqual(cells[0]["veg_type"], 4)


class DatasetV2Tests(unittest.TestCase):
    """Тества build_dataset_v2 с минимални синтетични данни."""

    def _make_meteo(self):
        dates = pd.date_range("2023-12-29", periods=6, freq="D")
        return pd.DataFrame({
            "date": dates,
            "lat": 41.3,
            "lon": 22.4,
            "temp": [8.0] * 6,
            "humidity": [75.0] * 6,
            "wind_speed": [10.0] * 6,
            "precip": [0.0] * 6,
            "month": dates.month,
        })

    def test_positive_cell_day_is_marked_fire_1(self):
        """Клетка-ден в positive_cell_days получава fire=1."""
        meteo = self._make_meteo()
        # Клетката (0,0) отговаря на lat≈41.29, lon≈22.41
        positive = {(0, 0, "2024-01-02")}
        masked: set = set()

        with patch.object(train, "DATA_DIR", Path(tempfile.mkdtemp())):
            # Без граница → всички клетки в bbox
            train.DATA_DIR.mkdir(exist_ok=True)
            df = train.build_dataset_v2(meteo, positive, masked)

        fire_rows = df[df["fire"] == 1]
        self.assertGreater(len(fire_rows), 0, "Трябва поне един positive ред")

    def test_masked_cell_day_is_not_negative(self):
        """Клетка-ден в masked_cell_days получава fire=-1, не 0."""
        meteo = self._make_meteo()
        positive: set = set()
        masked = {(0, 0, "2024-01-02")}

        with patch.object(train, "DATA_DIR", Path(tempfile.mkdtemp())):
            train.DATA_DIR.mkdir(exist_ok=True)
            df = train.build_dataset_v2(meteo, positive, masked)

        masked_rows = df[df["fire"] == -1]
        self.assertGreater(len(masked_rows), 0, "Трябва поне един masked ред")
        # Masked не трябва да е 0
        target_date = pd.Timestamp("2024-01-02")
        row = df[df["date"] == target_date]
        if len(row):
            self.assertEqual(int(row["fire"].iloc[0]), -1)

    def test_dataset_has_lag_features(self):
        """build_dataset_v2 трябва да съдържа fwi_lag1 колона."""
        meteo = self._make_meteo()
        with patch.object(train, "DATA_DIR", Path(tempfile.mkdtemp())):
            train.DATA_DIR.mkdir(exist_ok=True)
            df = train.build_dataset_v2(meteo, set(), set())
        self.assertIn("fwi_lag1", df.columns)
        self.assertEqual(df.attrs["training_resolution"], "0.1-degree map cells")

    def test_positive_not_overwritten_by_masked(self):
        """Ако клетка-ден е едновременно в positive и masked, fire=1 (не -1)."""
        meteo = self._make_meteo()
        key = (0, 0, "2024-01-02")
        positive = {key}
        masked = {key}  # cluster_fire_events го изключва, но тестваме build_dataset_v2

        with patch.object(train, "DATA_DIR", Path(tempfile.mkdtemp())):
            train.DATA_DIR.mkdir(exist_ok=True)
            df = train.build_dataset_v2(meteo, positive, masked)

        target_date = pd.Timestamp("2024-01-02")
        row = df[df["date"] == target_date]
        if len(row):
            self.assertEqual(int(row["fire"].iloc[0]), 1,
                             "positive трябва да надделява над masked")


class ClusterFireEventsTests(unittest.TestCase):
    """Тества cluster_fire_events с малки синтетични данни."""

    def _make_firms_row(self, lat, lon, date_str, frp=10.0):
        return {"latitude": lat, "longitude": lon,
                "acq_date": pd.Timestamp(date_str), "frp": frp}

    def test_single_point_medium_threshold(self):
        """Единична точка с frp>=5 и min_duration=1 → 1 positive cell-day."""
        df = pd.DataFrame([self._make_firms_row(42.0, 25.0, "2023-07-15", frp=6.0)])
        mask = np.ones(1, dtype=bool)
        pos, msk = train.cluster_fire_events(df, mask, radius_m=5000, time_gap=2,
                                             min_duration=1, min_max_frp=5.0)
        self.assertEqual(len(pos), 1)
        self.assertEqual(len(msk), 0)

    def test_two_day_event_day1_positive_day2_masked(self):
        """Събитие от 2 дни: ден 1 → positive, ден 2 → masked."""
        rows = [
            self._make_firms_row(42.0, 25.0, "2023-07-15", frp=8.0),
            self._make_firms_row(42.0, 25.0, "2023-07-16", frp=8.0),
        ]
        df = pd.DataFrame(rows)
        mask = np.ones(2, dtype=bool)
        pos, msk = train.cluster_fire_events(df, mask, radius_m=5000, time_gap=2,
                                             min_duration=1, min_max_frp=5.0)
        self.assertEqual(len(pos), 1)
        self.assertEqual(len(msk), 1)
        # Ден 1 не е в masked
        self.assertTrue(pos.isdisjoint(msk))

    def test_low_frp_event_excluded(self):
        """Точка с frp < min_max_frp → нито positive, нито masked."""
        df = pd.DataFrame([self._make_firms_row(42.0, 25.0, "2023-07-15", frp=1.0)])
        mask = np.ones(1, dtype=bool)
        pos, msk = train.cluster_fire_events(df, mask, radius_m=5000, time_gap=2,
                                             min_duration=1, min_max_frp=5.0)
        self.assertEqual(len(pos), 0)
        self.assertEqual(len(msk), 0)

    def test_forest_mask_excludes_non_forest_points(self):
        """Точки с forest_mask=False се игнорират изцяло."""
        df = pd.DataFrame([self._make_firms_row(42.0, 25.0, "2023-07-15", frp=10.0)])
        mask = np.zeros(1, dtype=bool)  # не е гора
        pos, msk = train.cluster_fire_events(df, mask, radius_m=5000, time_gap=2,
                                             min_duration=1, min_max_frp=5.0)
        self.assertEqual(len(pos), 0)
        self.assertEqual(len(msk), 0)


class BootstrapCITests(unittest.TestCase):
    def test_ci_bounds_are_ordered(self):
        """bootstrap_auc_ci трябва да връща lo <= hi."""
        rng = np.random.default_rng(0)
        y = (rng.random(200) > 0.97).astype(int)
        s = rng.random(200)
        lo, hi = train.bootstrap_auc_ci(y, s, n_boot=100)
        self.assertLessEqual(lo, hi)

    def test_ci_within_unit_interval(self):
        rng = np.random.default_rng(1)
        y = (rng.random(300) > 0.95).astype(int)
        s = rng.random(300)
        lo, hi = train.bootstrap_auc_ci(y, s, n_boot=100)
        self.assertGreaterEqual(lo, 0.0)
        self.assertLessEqual(hi, 1.0)


if __name__ == "__main__":
    unittest.main()
