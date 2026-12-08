# Architecture

## ML модел

Метаданните в `ml/model_meta.json` описват модел за относителен риск върху клетки с резолюция 0.1 градуса; броят клетки е 1358. Резултатът е относителен риск, а не калибрирана вероятност за пожар.

### Признаци

Моделът използва 20 признака, в реда от метаданните:

1. `temp`
2. `humidity`
3. `wind_speed`
4. `precip`
5. `fwi`
6. `ffmc`
7. `dmc`
8. `dc`
9. `isi`
10. `bui`
11. `veg_type`
12. `fwi_lag1`
13. `fwi_lag2`
14. `fwi_lag3`
15. `temp_lag1`
16. `temp_lag2`
17. `temp_lag3`
18. `precip_lag1`
19. `precip_lag2`
20. `precip_lag3`

### Прагове и оценка

| Ниво | Праг от `risk_thresholds` |
| --- | ---: |
| Умерен (`moderate`) | 0.14838048935866474 |
| Висок (`high`) | 0.24602598292389816 |
| Екстремен (`extreme`) | 0.3473144930240087 |

Bootstrap доверителният интервал за AUC е 0.632–0.723 (`bootstrap_ci_auc.lo`–`bootstrap_ci_auc.hi`).

Версията на данните е `firms_bulgaria_2018_2025.csv:be1745a7, firms_forest_mask.npy:8228009e`.

### Зареждане в API и Docker

`apps/api/src/services/model.ts` избира `/app/ml`, когато там съществува `fire_risk.onnx`; иначе използва `ml` спрямо директорията на модула. От избраната директория API чете `model_meta.json`.

`apps/api/Dockerfile.compose` копира `ml/fire_risk.onnx` и `ml/model_meta.json` в `/app/ml/`.
