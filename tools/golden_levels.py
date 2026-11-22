"""Golden level data for the TypeScript converter, built by the Minimai engine's own Python builder.

    MINIMAI_DIR=<your minimai checkout> npm run engine:goldens

or directly, with a Python that has the engine's dependencies:

    python tools/golden_levels.py <your minimai checkout> fixtures/levels fixtures/maidata.txt

Copies the given maidata files into the folder (created if missing; it is not in git), then for every
``<stem>.txt`` maidata in the folder and every non-empty ``&inote_N`` in it, writes
``<stem>.<N>.json.gz`` (the level data the engine tool would package) or ``<stem>.<N>.error.txt``.
The level data matches ``build_song_levels`` in ``minimai/test_level.py``.

Beside each level, ``<stem>.<N>.counts.json``: its scored notes tallied by the engine's own classes
(``is_scored``, ``score_weight()``, the family's break test) and the totals from ``minimai/lib/scoring.py``'s
functions, as ``add_note_to_total`` sums them. No game runtime is needed.
"""

import gzip
import json
import re
import shutil
import sys
from pathlib import Path


def main(engine_dir: Path, folder: Path, sources: list[Path]):
    folder.mkdir(parents=True, exist_ok=True)
    for source in sources:
        shutil.copyfile(source, folder / source.name)

    sys.path.insert(0, str(engine_dir))
    from sonolus.build.level import build_level_data
    from sonolus.script.level import LevelData

    from minimai.level_builder import LevelBuilder
    from minimai.lib import scoring
    from minimai.lib.hold import is_break_hold
    from minimai.lib.note import is_break
    from minimai.lib.slide import is_break_slide
    from minimai.lib.touch import is_break_touch
    from minimai.lib.touch_hold import is_break_touch_hold
    from minimai.play.hold import BaseHold
    from minimai.play.note import BaseNote
    from minimai.play.slide import BaseSlide
    from minimai.play.touch import BaseTouch
    from minimai.play.touch_hold import BaseTouchHold
    from minimai.play.initialization import Initialization
    from minimai.simai import read_maidata

    def get_float_or_none(maidata: dict[str, str], key: str) -> float | None:
        try:
            return float(maidata[key].strip())
        except (KeyError, ValueError):
            return None

    break_tests = [
        (BaseNote, is_break),
        (BaseHold, is_break_hold),
        (BaseTouch, is_break_touch),
        (BaseTouchHold, is_break_touch_hold),
        (BaseSlide, is_break_slide),
    ]

    def number(value) -> int | float:
        value = float(value)
        return int(value) if value.is_integer() else value

    def counts_of(entities) -> dict:
        by_weight: dict[str, int] = {}
        breaks = 0
        base = bonus = dx = 0.0
        for entity in entities:
            archetype = type(entity)
            if not getattr(archetype, "is_scored", False):
                continue
            [test] = [test for family, test in break_tests if issubclass(archetype, family)]
            weight = archetype.score_weight()
            if test(archetype.key):
                breaks += 1
                base += scoring.get_break_base()
                bonus += scoring.get_break_bonus()
            else:
                key = str(number(weight))
                by_weight[key] = by_weight.get(key, 0) + 1
                base += scoring.get_normal_base() * weight
            dx += scoring.get_dx()
        return {
            "byWeight": dict(sorted(by_weight.items())),
            "breaks": breaks,
            "scoredNotes": sum(by_weight.values()) + breaks,
            "totals": {"base": number(base), "bonus": number(bonus), "dx": number(dx)},
        }

    for path in sorted(folder.glob("*.txt")):
        text = path.read_text(encoding="utf-8-sig")
        maidata = read_maidata(text)
        wholebpm = get_float_or_none(maidata, "wholebpm") if "wholebpm" in maidata else 0
        charts = sorted(
            int(m.group(1)) for key, value in maidata.items() if (m := re.fullmatch(r"inote_(\d+)", key)) and value.strip()
        )
        for chart in charts:
            for old in folder.glob(f"{path.stem}.{chart}.*"):
                old.unlink()
            try:
                builder = LevelBuilder()
                builder.parse_maidata(text, chart)
                entities = [Initialization(count_in_bpm=wholebpm), *builder.get_level()]
                first = get_float_or_none(maidata, f"first_{chart}")
                if first is None:
                    first = get_float_or_none(maidata, "first") or 0.0
                data = build_level_data(LevelData(bgm_offset=first, entities=entities))
            except Exception as error:  # noqa: BLE001 - the error text is the fixture
                (folder / f"{path.stem}.{chart}.error.txt").write_text(f"{type(error).__name__}: {error}\n", encoding="utf-8")
                print(f"{path.stem} &inote_{chart}: {error}")
                continue
            body = json.dumps(data, separators=(",", ":"), allow_nan=False).encode("utf-8")
            (folder / f"{path.stem}.{chart}.json.gz").write_bytes(gzip.compress(body, mtime=0))
            (folder / f"{path.stem}.{chart}.counts.json").write_text(json.dumps(counts_of(entities), indent=1) + "\n", encoding="utf-8")
            print(f"{path.stem} &inote_{chart}: {len(data['entities'])} entities")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), [Path(p).resolve() for p in sys.argv[3:]])
