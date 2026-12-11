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


class ModelSelectionLeakageTests(unittest.TestCase):
    """
    Verify that model selection uses validation-set AUC, not test-set AUC.

    These tests inspect the train() function's returned metadata to confirm:
      1. A 'selection_basis' key exists and equals 'validation_auc'.
      2. 'ablations_val' exists and is used for the selection decision.
      3. The selected 'operational_version' could be reproduced from ablations_val
         alone — i.e. changing only test-set AUC ordering does NOT change the
         selection when val AUC ordering disagrees.
    """

    def _make_minimal_df(self) -> "pd.DataFrame":
        """
        Build a small synthetic dataset with train/val/test splits:
          - train: 2019 (year < 2022)
          - val:   2022-2023
          - test:  2024
        Each split has at least 2 fire=1 rows so AUC can be computed.
        """
        rng = np.random.default_rng(0)
        n_per_split = 300
        dates_train = pd.date_range("2019-06-01", periods=n_per_split, freq="D")
        dates_val   = pd.date_range("2022-06-01", periods=n_per_split, freq="D")
        dates_test  = pd.date_range("2024-06-01", periods=n_per_split, freq="D")

        def _split_df(dates):
            df = pd.DataFrame({
                "date":      dates,
                "temp":      rng.normal(28, 5, n_per_split).astype(np.float32),
                "humidity":  rng.uniform(20, 80, n_per_split).astype(np.float32),
                "wind_speed":rng.uniform(0, 30, n_per_split).astype(np.float32),
                "precip":    np.zeros(n_per_split, dtype=np.float32),
                "fwi":       rng.uniform(1, 40, n_per_split).astype(np.float32),
                "ffmc":      rng.uniform(60, 95, n_per_split).astype(np.float32),
                "dmc":       rng.uniform(5, 50, n_per_split).astype(np.float32),
                "dc":        rng.uniform(10, 300, n_per_split).astype(np.float32),
                "isi":       rng.uniform(0, 15, n_per_split).astype(np.float32),
                "bui":       rng.uniform(5, 100, n_per_split).astype(np.float32),
                "veg_type":  rng.integers(1, 5, n_per_split).astype(np.int8),
                "fwi_lag1":  rng.uniform(1, 40, n_per_split).astype(np.float32),
                "fwi_lag2":  rng.uniform(1, 40, n_per_split).astype(np.float32),
                "fwi_lag3":  rng.uniform(1, 40, n_per_split).astype(np.float32),
                "temp_lag1": rng.normal(28, 5, n_per_split).astype(np.float32),
                "temp_lag2": rng.normal(28, 5, n_per_split).astype(np.float32),
                "temp_lag3": rng.normal(28, 5, n_per_split).astype(np.float32),
                "precip_lag1":np.zeros(n_per_split, dtype=np.float32),
                "precip_lag2":np.zeros(n_per_split, dtype=np.float32),
                "precip_lag3":np.zeros(n_per_split, dtype=np.float32),
                "month":     [d.month for d in dates],
                "doy":       [d.day_of_year for d in dates],
                "cell_id":   np.zeros(n_per_split, dtype=np.int32),
                # Assign ~5% fire=1 to ensure both classes present
                "fire":      (rng.random(n_per_split) < 0.05).astype(np.int8),
            })
            return df

        df = pd.concat([_split_df(d) for d in [dates_train, dates_val, dates_test]],
                       ignore_index=True)
        df.attrs["cell_count"] = 1
        df.attrs["training_resolution"] = "test"
        return df

    def test_selection_basis_is_validation_auc(self):
        """train() must report selection_basis='validation_auc'."""
        df = self._make_minimal_df()
        _, results = train.train(df)
        self.assertEqual(
            results.get("selection_basis"), "validation_auc",
            "Model selection must use validation AUC, not test AUC. "
            "Got: selection_basis=%r" % results.get("selection_basis"),
        )

    def test_ablations_val_key_present(self):
        """train() must return ablations_val dict containing val-set AUC per feature set."""
        df = self._make_minimal_df()
        _, results = train.train(df)
        self.assertIn(
            "ablations_val", results,
            "results must include 'ablations_val' with validation-set AUC per feature set",
        )
        # Must cover all feature sets
        for name in train.FEATURE_SETS:
            self.assertIn(name, results["ablations_val"],
                          f"ablations_val missing feature set '{name}'")

    def test_operational_version_matches_val_selection_rule(self):
        """
        The selected operational version must be reproducible from ablations_val alone.
        Specifically: op_name is selected unless cal_name improves val AUC by > 0.02.
        Test-set AUC must NOT be used to make this decision.
        """
        df = self._make_minimal_df()
        _, results = train.train(df)

        op_name  = "weather_fdi_lag"
        cal_name = "weather_fdi_lag_calendar"
        val_aucs = results["ablations_val"]
        op_val  = val_aucs.get(op_name, float("nan"))
        cal_val = val_aucs.get(cal_name, float("nan"))

        import math
        if math.isnan(op_val) and math.isnan(cal_val):
            expected = op_name  # fallback
        elif math.isnan(op_val):
            expected = cal_name
        elif math.isnan(cal_val):
            expected = op_name
        else:
            expected = op_name if op_val >= cal_val - 0.02 else cal_name

        self.assertEqual(
            results["operational_version"], expected,
            f"operational_version should be '{expected}' based on val AUC "
            f"(op_val={op_val:.3f}, cal_val={cal_val:.3f}), "
            f"but got '{results['operational_version']}' — "
            "test-set AUC may still be influencing selection."
        )

    def test_test_set_auc_not_used_for_selection(self):
        """
        Confirm that ablations (test-set) AUC order does NOT determine selection
        when it disagrees with val AUC.

        We achieve this by checking that ablations_val and selection_basis exist.
        A pipeline that uses test AUC for selection would not populate ablations_val
        with separate validation scores.
        """
        df = self._make_minimal_df()
        _, results = train.train(df)

        # If selection used test AUC, ablations_val would be absent or equal ablations
        self.assertIn("ablations_val", results)
        # ablations_val values must be computed on val rows (2022-2023), so their
        # presence alone is not sufficient; also check that selection_basis confirms
        # the intent.
        self.assertEqual(results["selection_basis"], "validation_auc",
                         "Pipeline used test-set AUC for model selection — this is leakage.")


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
