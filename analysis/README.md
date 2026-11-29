# Synthetic Book stress models

The model isolates liquidation trigger distance, execution shortfall, stale resting fills and funding. The checked-in CSVs record selected scenarios from the November 2026 study. See [the parameter study](../docs/research/book-parameters-2026-11.md) for assumptions and measured inputs.

```sh
python3 -c 'from analysis.book_model import synthetic_close; print(synthetic_close())'
```
