#!/usr/bin/env python3
"""Cut a talking-head project in two calls (§558): a plan, then its apply.

Without `plan`: transcribes any clip on the speech track that has no transcript (the only file it may write
beside a clip), runs the mechanical pass (layer 1 of lib/speech_energy, where the sound is, then rm_fillers
keeps, put on the timeline with jump_cut) in memory, and writes the result as an editable plan, cut-plan.md in the
project folder, in speech_edit's text format. The plan only labels (PL89, "steps are computation, the agent is the
reasoning"): every saying is a row of `## Cut`, and the select-takes rules (lib/take_select.py) only tag the rows they
question (retake?, false-start?, repeat?, noise?). `## Unused` lists the words the silence took. Nothing in
project.json changes.

With `plan` (that file, edited or not, or its text): rebuilds the same in-memory base from the same project
and transcripts (refusing a plan made from a speech track or transcripts that have changed since: the plan
carries speech_text's stamp of the base), and applies the plan through speech_edit's save path
(lib/speech_apply.apply): one guarded write, a version first, every other layer carried from the project as it
was. The write records the cut (`cleanCut`). With no usable speech, the plan removes silences only (waveform_trim
keeps through jump_cut). A tag is never refused, only noted; the stale-plan refusal protects edits made meanwhile.
The apply answers with every seam (_seams). Each call prints one short JSON answer.
"""
import argparse, contextlib, copy, hashlib, io, json, os, re, sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "lib"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))
from common import fail, get_duration, whisper_weight_path, DEFAULT_WHISPER_MODEL, WHISPER_MODEL_CHOICES
from ai_video import save_project_changes
from lib import project_revisions, speech_apply, speech_energy, speech_rehear, speech_source, speech_text, write_places
from lib.converted import is_as_long, original_of
from lib.project_tracks import normalize_tracks
from lib.project_status import is_storyboard_stage
from lib.project_versions import commit_version, is_own_repo
from lib.speech_apply import apply
from lib.speech_build import DEFAULT_FEEL, FEELS
from lib.speech_carry import TimeMap, carry
from lib.near import middles, near
from lib.speech_lines import _ends_sentence, load_words, norm, read_once, sidecar_for
from lib.take_select import BREAK_GAP_S, Selection, Unit, phrase_retakes, select
from lib.speech_units import (FALLBACK_ERRORS, HESITATION_S, NON_MEDIA as _NON_MEDIA, UNIT_MAX_TOKENS,  # noqa: F401
                               build_units as _units, filler_test as _filler_test, find_track as _track,
                               install_sidecar as _install_sidecar, line_key as _line_key, media_items as _media,
                               quiet as _quiet, resolve_path as _resolve, resolved_item as _resolved,
                               sidecar_refusal as _sidecar_refusal, speech_track_id as _speech_track_id,
                               stem_clash as _stem_clash)
from lib import speech_units
from lib.speech_units import (DENSE_WINDOW_S, DENSE_WORDS, MADE_UP_MEDIAN_S, MIN_WORDS_PER_S,  # noqa: F401
                               NON_SPACED, ZERO_LENGTH_S, ZERO_SHARE, hardly_speech as _hardly_speech,
                               language_of as _language, made_up as _made_up,
                               mark_made_up_tails as _mark_made_up_tails)
from steps.audio import waveform_trim
from steps.edit import jump_cut
from steps.speech import rm_fillers
from steps.speech.transcribe import transcribe as transcribe_file

VERSION_MESSAGE = "version: before cut"
PLAN_FILE = "cut-plan.md"
PLAN_HELP = ("Edit, then run cut with plan. Silences and fillers are already gone; every saying is a row of ## Cut, "
             "in recording order, and nothing else is removed. A tag ending in ? is a label, never a cut: retake? and "
             "false-start? name the take said after it (delete this row to keep that one); repeat? names words said "
             "again later (delete them to keep the last saying); restart? names a word cut off mid-way (delete it to start on "
             "the second try); slow? names words said at half the pace around them, maybe a line said twice and written once; "
             "noise? names words with no voice under them. Delete "
             "rows or words, move rows to reorder, never add or change a word. A ## Unused row went with the silence "
             "(no sound, or no voice, under it), or [earlier] before this cut, said just before its time: move it into "
             "## Cut to keep it.")
# The labels a plan's ## Cut rows carry (PL89), from the take rules' whys: for a whole take, and for words inside one.
_LABEL = {"retake": "retake?", "repeat": "retake?", "false-start": "false-start?", "restart": "false-start?",
          "abandoned": "false-start?", "pause": "noise?", "inaudible": "noise?", "noise": "noise?"}
_SPAN_LABEL = {"retake": "repeat?", "repeat": "repeat?", "restart": "repeat?", "false-start": "false-start?",
               "abandoned": "false-start?"}
SEAMS_MAX = 40
REHEAR_ALT_MODEL = "tiny.en-q5_1"   # the second hearing of a slow phrase (§596: 32 MB, hears what base.en does), English
# A word cut off mid-way and said again (2b, kung fu run 4): letters then a hyphen, then nothing or one digit (whisper wrote
# " Uni-3" for "Uni-", a pause and "Unitree"). A hyphenated word ("well-known") or a name with a number ("COVID-19",
# "F-16") is whole.
_CUT_OFF = re.compile(r"^[^\W\d_]+-\d?$")
SEAM_EDGE_S = 0.02
PREV_PLAN_FILE = "cut-plan.prev.md"
LOSES_MOST = 0.1            # warn when a clip keeps under this share of its length
# What the carry report flags about the other layers, by kind, in the answers.
LAYER_FLAGS = ("overlay_", "linked_", "caption_", "audio_", "marker_", "bed_check_timing", "scene3d_")
# The marker a cut leaves on the project, written in the same guarded write as the cut. A project carrying it
# is not cut again unless `recut` is passed: a second pass would cut the first pass's output.
MARKER_KEY = "cleanCut"
STEP_VERSION = 1
TEXT_CAP_BYTES = 3000
SILENCE_THRESHOLD_DB = -30.0  # waveform_trim's defaults; `silence-threshold` overrides the level
THRESHOLD_SPEECH_WARNING = ("silence-threshold only changes clips with no transcript; speech clips use their own "
                            "speech level.")
SILENCE_THRESHOLD_RANGE = (-60.0, -10.0)
SILENCE_MIN_S = 0.3


def _load(project_path):
    with open(project_path, encoding="utf-8") as f:
        return json.load(f)



def _rehear_slow(project, track_id, project_dir, model, language):
    """lib/speech_rehear over every clip's transcript of the track, with this module's transcriber (looked up at call
    time): a phrase whisper wrote once though it was said twice is heard again, bounded. [{clip, at, was, heard}]."""
    import tempfile, shutil
    files, seen = [], set()
    for it in speech_units.media_items(_track(project, track_id)[1]):
        r = speech_units.resolved_item(it, project_dir)
        sc = sidecar_for(r)
        if sc and sc not in seen:
            seen.add(sc)
            files.append((sc, r["src"]))
    # the longest-held phrases first, across every clip, within one budget
    budget, chosen = speech_rehear.Budget(), {}
    for held, sc, src, i, j, secs in sorted(((h, sc, src, i, j, s) for sc, src in files
                                             for h, i, j, s in speech_rehear.candidates(sc)), key=lambda c: -c[0]):
        if budget.take(secs):
            chosen.setdefault(sc, set()).add((i, j))
    out = []
    for sc, src in files:
        if sc not in chosen:
            continue

        def window(start, end, src=src, with_model=model):
            tmp = tempfile.mkdtemp(prefix="montaj-rehear-")
            try:
                spec = os.path.join(tmp, "window.json")
                Path(spec).write_text(json.dumps({"input": src, "keeps": [[max(0.0, start), end]]}), encoding="utf-8")
                prefix = os.path.join(tmp, "heard")
                ok, _ = speech_units.quiet(transcribe_file, spec, prefix, with_model, language)
                if not ok or not os.path.isfile(prefix + ".json"):
                    return []
                doc = json.loads(Path(prefix + ".json").read_text(encoding="utf-8"))
                return [((e.get("text") or ""), e["offsets"]["from"] / 1000.0, e["offsets"]["to"] / 1000.0)
                        for e in doc.get("transcription", []) if "from" in (e.get("offsets") or {})]
            except (OSError, ValueError, KeyError):
                return []
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # CV: one model can hear a repeat once on every window; base.en (shipped) is the second hearing, in English
        second = _second_listen(language, model)
        alt = (lambda start, end, src=src, second=second: window(start, end, src, second)) if second else None
        out += speech_rehear.rehear_file(sc, src, window, speech_rehear.Budget(phrases=10 ** 6, seconds=float("inf")),
                                         only=chosen[sc], alt=alt)
    return out


def _second_listen(language, model):
    """The model cut's second listen uses (§596): REHEAR_ALT_MODEL, in English, when its weight is installed and it is not
    the model already used; else None. A missing weight would fall back to turbo, the hearing that collapsed the repeat."""
    if (language or "").split("-")[0].lower() != "en" or model == REHEAR_ALT_MODEL:
        return None
    return REHEAR_ALT_MODEL if whisper_weight_path(REHEAR_ALT_MODEL) else None


def _transcribe_missing(project, track_id, project_path, project_dir, model, language):
    """lib/speech_units.transcribe_missing with this module's transcriber (looked up at call time)."""
    return speech_units.transcribe_missing(project, track_id, project_path, project_dir, model, language, transcribe_file,
                                           redo_full_file=True)


def _window(item, src):
    if "inPoint" in item and "outPoint" in item:
        return float(item["inPoint"]), float(item["outPoint"])
    return 0.0, float(item.get("sourceDuration") or get_duration(src))


def _seconds(track, project_dir):
    total = 0.0
    for it in _media(track):
        lo, hi = _window(it, _resolve(it["src"], project_dir))
        total += max(0.0, hi - lo) / float(it.get("speed") or 1)
    return total


def _cuttable(item):
    return item.get("speed", 1) == 1 and not item.get("keyframes") and not item.get("loop")


def _window_has(keeps, lo, hi):
    return any(min(e, hi) - max(s, lo) >= 0.05 for s, e in keeps)


def _in_window(keeps, lo, hi):
    """The keeps clipped to the clip's window: jump_cut refuses a keep wholly outside it (a clip already cut)."""
    return [[max(s, lo), min(e, hi)] for s, e in keeps if min(e, hi) - max(s, lo) > 0]


def _cut(work, project_path, ti, cid, src, keeps, lineage):
    """jump_cut one clip in memory; each new piece's lineage is the clip it came from (as on disk)."""
    before = {x["id"] for x in work["tracks"][ti]["items"]}
    jump_cut.cut_clip(work, project_path, cid, spec={"input": src, "keeps": keeps}, track_index=ti)
    origin = lineage.get(cid, cid)
    for x in work["tracks"][ti]["items"]:
        if x["id"] not in before:
            lineage[x["id"]] = origin


def _for_fillers(raw, placed, fillers):
    """{position: word} of what rm_fillers.spec_keeps reads of a source's words as placed: its fillers, and the first
    word that is none (where the head is snapped to)."""
    out, other = {}, False
    for n, (w, p) in enumerate(zip(raw, placed)):
        filler = bool(fillers.match(w.text.strip(".,!?")))
        if filler or not other:
            out[n] = {"text": w.text, "start": p.start, "end": p.end}
        other = other or not filler
    return out


def _mechanical(work, project_path, ti, project_dir, fillers, lineage, whole=None, filler_spans=None, refiner=None,
                guard=None, held=None):
    """The mechanical pass per clip, in memory, put on the timeline with jump_cut: layer 1's keeps (lib/speech_energy:
    where the sound is, its silences over max-pause cut to their breaths), then rm_fillers cuts each filler word's
    placed span (its own voiced frames). fillers: rm_fillers' compiled pattern. A clip whose words are made up or
    too few to be speech (b-roll) is left whole and added to `whole`. filler_spans: {source: [(start, end)]} of the
    filler words cut, for removed.by. refiner: cut's speech_energy.Refiner. guard(item id, source start, source
    end) -> True when cutting that span of the item would move a layer's start (an overlay) onto another's (D2):
    that silence is kept whole, and its time on the timeline added to `held`. (filler words removed, warnings)."""
    removed, warnings = 0, []
    ids = [it["id"] for it in _media(work["tracks"][ti])]
    heard = {}                  # source: its words and what is looked up in them, once for all its pieces
    for cid in ids:
        it = next(x for x in work["tracks"][ti]["items"] if x["id"] == cid)
        r = _resolved(it, project_dir)
        sidecar = sidecar_for(r)
        if not sidecar:
            continue
        if not _cuttable(it):
            warnings.append(f"no filler or pause cut on {cid}: it has keyframes, a speed change or a loop")
            continue
        raw = load_words(sidecar)
        if not raw:
            continue
        if r["src"] not in heard:
            placed, _, _ = refiner(r["src"], speech_text._media_for(r, sidecar), raw)
            raw = refiner.raw.get(r["src"], raw)      # §577: a broken stretch's words, transcribed again
            heard[r["src"]] = raw, placed, middles(raw), middles(placed), _for_fillers(raw, placed, fillers)
        raw, placed, said_in, placed_in, for_fillers = heard[r["src"]]
        lo, hi = _window(it, r["src"])
        inside = [{"text": raw[n].text, "start": raw[n].start, "end": raw[n].end} for n in said_in(lo, hi)]
        span = max(hi - lo, 1e-6)
        if _made_up(inside) or _hardly_speech(inside, span):
            warnings.append(f"kept {cid} whole: its words do not look like speech (b-roll?)")
            if whole is not None:
                whole.add(cid)
            continue
        if guard is not None:
            for n, (s0, s1) in enumerate(refiner.silences(r["src"])):
                a, b = max(lo, s0 + refiner.breath), min(hi, s1 - refiner.breath)
                if b - a > 1e-6 and guard(cid, a, b):
                    refiner.hold(r["src"], n)
                    if held is not None:
                        held.append(f"{float(it.get('start', 0)) + s0 - lo:.1f} s")
        keeps = [list(k) for k in refiner.keeps(r["src"])]
        # sound before the clip's first word or after its last belongs to no word (layer 2): not speech; sound in the
        # first word's whisper span before its placement (the last's after it) is that word's, drifted
        mine = placed_in(lo, hi)
        placed_words = dict(for_fillers)
        if mine:
            first, last = min(mine, key=lambda n: placed[n].start), max(mine, key=lambda n: placed[n].end)
            w0 = min(placed[first].start, raw[first].start) - refiner.breath
            w1 = max(placed[last].end, raw[last].end if any(c.isalnum() for c in raw[last].text) else 0.0) + refiner.breath
            keeps = [[max(a, w0), min(b, w1)] for a, b in keeps if min(b, w1) - max(a, w0) > 1e-6]
            if first in placed_words:   # rm_fillers snaps the head to the first word: to its drifted sound too
                placed_words[first] = {**placed_words[first], "start": min(placed[first].start, raw[first].start)}
        keeps, cuts, _ = rm_fillers.spec_keeps(keeps, list(placed_words.values()), fillers)
        if not _window_has(keeps, lo, hi):
            continue
        removed += sum(1 for c in cuts if lo <= (c["start"] + c["end"]) / 2 < hi)
        if filler_spans is not None:
            filler_spans.setdefault(_resolve(it["src"], project_dir), []).extend((c["start"], c["end"]) for c in cuts)
        clipped = _in_window(keeps, lo, hi)
        if sum(e - s0 for s0, e in clipped) < LOSES_MOST * span:
            kept_share = round(100 * sum(e - s0 for s0, e in clipped) / span)
            warnings.append(f"{cid} keeps only {kept_share}% of its length")
        _cut(work, project_path, ti, cid, it["src"], clipped, lineage)
    return removed, warnings


def _silence_cut(work, project_path, ti, project_dir, lineage, untranscribed_only=False, threshold=SILENCE_THRESHOLD_DB):
    """waveform_trim keeps per clip through jump_cut, in memory (every clip, or only those with no transcript),
    at `threshold` dB. Returns warnings."""
    warnings = []
    for cid in [it["id"] for it in _media(work["tracks"][ti])]:
        it = next(x for x in work["tracks"][ti]["items"] if x["id"] == cid)
        if untranscribed_only and sidecar_for(_resolved(it, project_dir)):
            continue
        if not _cuttable(it):
            warnings.append(f"no silence cut on {cid}: it has keyframes, a speed change or a loop")
            continue
        src = _resolve(it["src"], project_dir)
        recording = original_of(src)
        ok, spec = _quiet(waveform_trim.process_one, recording if is_as_long(src, recording) else src, threshold, SILENCE_MIN_S)
        if not ok:
            warnings.append(f"no silence cut on {cid}: {spec.get('message', spec.get('error', ''))}"[:300])
            continue
        lo, hi = _window(it, src)
        if not _window_has(spec["keeps"], lo, hi):
            continue
        _cut(work, project_path, ti, cid, it["src"], _in_window(spec["keeps"], lo, hi), lineage)
    return warnings


def _origin(disk, track_id, project_dir):
    """The disk project with the speech track's fresh clips (no inPoint/outPoint yet, as project creation
    leaves them) laid end to end over their whole source, the timeline jump_cut cuts them from. The project
    the other layers are carried from; never written."""
    origin = normalize_tracks(copy.deepcopy(disk))
    _, track = _track(origin, track_id)
    shift = 0.0
    for it in sorted(track["items"], key=lambda x: float(x.get("start", 0))):
        if "start" in it:
            it["start"] = round(float(it["start"]) + shift, 6)
        if "end" in it:
            it["end"] = round(float(it["end"]) + shift, 6)
        if it in _media(track) and not ("inPoint" in it and "outPoint" in it):
            dur = float(it.get("sourceDuration") or get_duration(_resolve(it["src"], project_dir)))
            it["inPoint"], it["outPoint"] = 0.0, dur
            it["end"] = round(float(it["start"]) + dur, 6)
            shift += dur
    return origin


def _carried(origin, work, ti, lineage, project_dir):
    """`origin` with the speech track replaced by work's, every other layer carried through speech_carry by
    the one map from origin's speech track to work's (the silence path; speech mode carries inside apply)."""
    items = work["tracks"][ti]["items"]
    prov = {it["id"]: {"old_id": lineage.get(it["id"], it["id"])} for it in items}
    fps = (origin.get("settings") or {}).get("fps") or 30
    tmap = TimeMap(origin["tracks"][ti]["items"], items, prov, project_dir=project_dir)
    candidate, report = carry(origin, ti, items, tmap, fps)
    return candidate, report.as_dict()


# ── units: one spoken sentence each ──────────────────────────────────────────

# ── the edited text ──────────────────────────────────────────────────────────

def _other_row(r):
    if r.kind == "gap":
        return f"-- gap {r.dur:.2f}"
    if r.kind in ("nospeech", "notranscript"):
        what = "no speech" if r.kind == "nospeech" else "no transcript"
        return f"-- {r.label} {r.t0:.2f}-{r.t1:.2f} {what}"
    return f"-- image {r.label} {r.dur:.2f}"


def _trimmed(row, drop):
    """The row without the word positions in `drop` (its own positions), pause markers kept where their
    words are."""
    keep = [k for k in range(len(row.words)) if k not in drop]
    if not keep:
        return None
    new_pos = {k: n for n, k in enumerate(keep)}
    pauses = {}
    for p, v in row.pauses.items():
        if p == len(row.words):
            pauses[len(keep)] = v
        elif p in new_pos:
            pauses[new_pos[p]] = v
    return speech_text.Row("speech", line=row.line, words=[row.words[k] for k in keep], pauses=pauses,
                           item_ids=row.item_ids, folded=row.folded)


# ── the plan ─────────────────────────────────────────────────────────────────

def _row_line(row, star=False):
    body = speech_text._row_text(row)
    return f"{'*' if star else ''}{row.line}{' ' + body if body else ''}"


def _timer(origin, work, ti, lineage):
    """Seconds on the timeline as it is now (before the cut) of a base row's first word."""
    by_id = {it["id"]: it for it in origin["tracks"][ti]["items"]}
    base = {it["id"]: it for it in work["tracks"][ti]["items"]}

    def at(item_id, s):
        it = by_id.get(lineage.get(item_id, item_id)) or base.get(item_id)
        if it is None:
            return 0.0
        return max(0.0, float(it.get("start", 0)) + (s - float(it.get("inPoint", 0))) / float(it.get("speed") or 1))

    def of_source(src, s):
        for it in by_id.values():
            if it.get("src") == src and float(it.get("inPoint", 0)) <= s < float(it.get("outPoint", 0)):
                return at(it["id"], s)
        return None
    return at, of_source


def _kept_whole(row):
    """The row with every pause marked as set by the text, a hair over what was read, so the apply's cap leaves
    it and the source clamps it back: the clip plays whole."""
    return speech_text.Row("speech", line=row.line, words=row.words,
                           pauses={k: round(v + 0.01, 2) for k, v in row.pauses.items()},
                           item_ids=row.item_ids, folded=row.folded)


def _plan(d, title, units, trailing, labels, gone, at, of_source, language, max_pause, project_dir, is_filler,
          whole=frozenset(), breath=None, threshold=SILENCE_THRESHOLD_DB, noise=frozenset(), left=frozenset(), over=None):
    """The plan: speech_edit's text format (PL89: it only labels). `## Cut` holds every saying, each row of the base
    (the mechanical pass: silences and fillers already gone) in recording order, tagged [time] or [time label]: the
    labels (`labels`, from _labels) question a take, never remove it. `gone`: {(letter, word index): why} of words the
    silence took with it (no sound, or no voice, under them): left out of their rows and listed under `## Unused`, as
    is every other word of a line the base does not play (an earlier cut's, tagged earlier). Times are of the timeline
    as it is now; line ids are the source's (lib/speech_lines). breath: written in the header, so the apply rebuilds
    the same base. left: the sources left out of a spine (§590, b-roll), whose words are never offered. over: _over of
    the cut the project carries, written in the header (§692, _waiting).
    Returns (text, kept rows [(id, t, words)], unused rows [(id, t, words, why)], {label: takes})."""
    head = speech_text.render(d, title, "none").split("\n")
    cut_at = head.index("## Cut")
    meta = (f"language {language} · max-pause {max_pause:.2f}" + (f" · breath {breath:.3f}" if breath is not None else "")
            + f" · silence {threshold:.1f}" + (f" · over {over}" if over else ""))
    out = [head[0], f"<!-- montaj cut plan v2 · {meta} -->",
           PLAN_HASH_LINE, f"<!-- {PLAN_HELP} -->"] + head[1:cut_at + 1] + [""]
    kept, unused, counts = [], [], {}

    def t_of(row, w=None):
        if not row.item_ids or not row.words:
            return 0.0
        return round(at(row.item_ids[0], (w or row.words[0]).start), 1)

    def first_row(ui):
        return units[ui][1][0][1] if ui is not None and 0 <= ui < len(units) and units[ui][1] else None

    rules = language.split("-")[0].lower() not in NON_SPACED      # the take rules run for this language
    slow_at = _slow_stretches(units) if rules else {}
    order = [row for _, urows, _ in units for _, row in urows]
    following = {id(a): b for a, b in zip(order, order[1:])}

    for ui, (u, urows, attached) in enumerate(units):
        out += [_other_row(r) for r in attached]
        mine, named = labels.get(ui, []), set()
        pos = 0
        for _, row in urows:
            n, letter = len(row.words), _line_key(row.line)[0]
            tags = []
            for label, span, other in mine:
                if span is None:
                    first = first_row(other)
                    tags.append(label + (f" {first.line} {t_of(first):.1f}" if first is not None else ""))
                    continue
                here = [row.words[k - pos].text for k in sorted(span) if pos <= k < pos + n]
                if len(here) == n:
                    # the whole row is the saying said again: a take of its own, named by the row said after it
                    nxt, at_k = None, 0
                    for _, r2 in urows:
                        if at_k > pos and any(k not in span for k in range(at_k, at_k + len(r2.words))):
                            nxt = r2
                            break
                        at_k += len(r2.words)
                    whole_label = "retake?" if label == "repeat?" else label
                    tags.append(whole_label + (f" {nxt.line} {t_of(nxt):.1f}" if nxt is not None else ""))
                elif here:
                    tags.append(f'{label} "{" ".join(here)}"')
            # PL89i: a restart right before the full line, which the take rules (3 words or more) leave unlabelled
            # (only where the take rules run, on the words the plan keeps, never on a clip kept whole)
            nxt = following.get(id(row))
            keep = lambda r: [w for w in r.words if (_line_key(r.line)[0], w.idx) not in gone]
            restart = None
            if (rules and not u.fixed and nxt is not None
                    and not any(tag.split()[0] in ("retake?", "repeat?", "false-start?") for tag in tags)):
                restart = _restart(row, nxt, keep(row), keep(nxt))
            if restart and restart[0] == "row":
                tags.append(f"retake? {nxt.line} {t_of(nxt):.1f}")
            elif restart:
                tags.append('repeat? "' + " ".join(w.text for w in keep(row)[:restart[1]]) + '"')
            if rules and not u.fixed:
                # a cut-off word with speech after it: deleting it starts the line on the second try
                ws = keep(row)
                for k, w in enumerate(ws):
                    if _cut_off(w.text) and (k < len(ws) - 1 or nxt is not None) and not any(w.text in tg for tg in tags):
                        tags.append(f'restart? "{w.text}"')
            if id(row) in slow_at and not any(tg.split()[0] in ("repeat?", "retake?") for tg in tags):
                tags.append(f'slow? "{slow_at[id(row)]}"')
            pos += n
            drop = {k for k, w in enumerate(row.words) if (letter, w.idx) in gone}
            if drop:
                lost = [row.words[k] for k in sorted(drop)]
                why = "noise" if all(gone[(letter, w.idx)] == "noise" for w in lost) else "inaudible"
                unused.append((row.line, t_of(row, lost[0]), " ".join(w.text for w in lost), why))
            trimmed = _trimmed(row, drop) if drop else row
            if trimmed is None:
                continue
            if row.item_ids and row.item_ids[0] in whole:
                trimmed = _kept_whole(trimmed)
            t = t_of(row)
            named.update(tag.split()[0] for tag in tags)
            out.append(f"{_row_line(trimmed)} [{t:.1f}{(' ' + '; '.join(tags)) if tags else ''}]")
            kept.append((row.line, t, " ".join(w.text for w in trimmed.words)))
        for label in named:            # one a take
            counts[label] = counts.get(label, 0) + 1
    out += [_other_row(r) for r in trailing]

    played = {(_line_key(r.line)[0], w.idx) for r in d.cut if r.kind == "speech" for w in r.words}
    spans = {}
    for r in d.cut:
        if r.kind == "speech":
            spans.setdefault(_line_key(r.line)[0], []).extend((w.start, w.end) for w in r.words)
    for ln in d.unused:
        letter = _line_key(ln.id)[0]
        missing = [w for w in ln.words if (letter, w.idx) not in played and (letter, w.idx) not in gone
                   and w.norm and not is_filler(w.norm)]
        if not missing:
            continue                 # only fillers went, which the counts carry
        src = next((s for s, lt in d.letters.items() if lt == letter), None)
        src = src if src is None or os.path.isabs(src) else os.path.join(project_dir, src)
        if src in left:
            continue
        t = of_source(src, missing[0].start) if src else None
        text = " ".join(w.text for w in missing)
        if t is None:
            # not on the timeline before this cut either (an earlier cut or the take split took it): listed to restore,
            # not counted, at the time it would play (PL89i: with no time the agent grepped the transcripts for it)
            near = _earlier_at(of_source, src, sorted(spans.get(letter, [])), missing[0].start, missing[-1].end) if src else None
            unused.append((ln.id, None if near is None else round(near, 1), text, "earlier"))
            continue
        why = "noise" if all((letter, w.idx) in noise for w in missing) else "inaudible"
        unused.append((ln.id, round(t, 1), text, why))
    if unused:
        unused.sort(key=lambda r: (r[1] is None, r[1] or 0.0, r[0]))
        out += ["", "## Unused", ""]
        out += [f"{i} {txt} [{why}]" if t is None else f"{i} {txt} [{t:.1f} {why}]" for i, t, txt, why in unused]
    return _seal("\n".join(out) + "\n"), kept, unused, counts


SLOW_SHARE = 0.5     # four words at under this share of their clip's pace ...
HELD_SHARE = 1.5     # ... held over this share of its median word length: maybe a line said twice and written once


def _slow_stretches(units):
    """{id(row): words} of the slowest four-word stretch of each sentence said at under SLOW_SHARE of its clip's pace,
    its words held long (HELD_SHARE of the clip's median word), no sentence ending inside it (CV pl89r: "Here's how it
    works" said twice was written once, at 1.7 words a second against 3.6). On the row its first word is in."""
    pace, lengths = {}, {}
    for u, urows, _ in units:
        ws = [(_line_key(row.line)[0], w) for _, row in urows for w in row.words]
        if len(ws) >= 3 and ws[-1][1].end - ws[0][1].start > 1e-6:
            pace.setdefault(ws[0][0], []).append(len(ws) / (ws[-1][1].end - ws[0][1].start))
        for letter, w in ws:
            lengths.setdefault(letter, []).append(w.end - w.start)
    med = lambda of: {letter: sorted(xs)[len(xs) // 2] for letter, xs in of.items()}
    pace, lengths = med(pace), med(lengths)
    out = {}
    for u, urows, _ in units:
        if getattr(u, "fixed", False):
            continue
        ws = [(row, _line_key(row.line)[0], w) for _, row in urows for w in row.words]
        best = None
        for k in range(len(ws) - 3):
            four = ws[k:k + 4]
            letter = four[0][1]
            if any(x[1] != letter for x in four) or letter not in pace or any(_ends_sentence(x[2].text) for x in four[:3]):
                continue
            span = four[-1][2].end - four[0][2].start
            rate = 4 / span if span > 1e-6 else float("inf")
            held = sum(x[2].end - x[2].start for x in four) / 4
            if rate < SLOW_SHARE * pace[letter] and held > HELD_SHARE * lengths[letter] and (best is None or rate < best[0]):
                best = (rate, four)
        if best:
            out[id(best[1][0][0])] = " ".join(x[2].text for x in best[1])
    return out


def _cut_off(text):
    """Whether a word was cut off mid-way (_CUT_OFF), its sentence punctuation left out."""
    return bool(_CUT_OFF.match(text.strip().rstrip(".,!?;:\u2026")))


def _restart(row, nxt, words=None, ahead=None):
    """A row that starts the line over right away (PL89i: "But in In" before "but in all seriousness"; "And if you And"
    before "you move or get scared"): ("row", None) when its first two words open the very next row of its clip,
    ("words", k) when it ends by saying its own first word again and the next row of its clip goes on with a word of
    the false start (its first k words), else None. A row that only ends on the word it began with is a real line
    broken at a pause ("We built this so we" / "could test it", 52's review S3)."""
    mine = row.words if words is None else words              # the words the plan keeps of each row
    norms = [w.norm for w in mine if w.norm]
    if nxt is None or _line_key(nxt.line)[0] != _line_key(row.line)[0] or len(norms) < 2:
        return None
    next_norms = [w.norm for w in (nxt.words if ahead is None else ahead) if w.norm]
    if len(next_norms) > 2 and next_norms[:2] == norms[:2]:
        return ("row", None)
    if len(norms) >= 3 and norms[-1] == norms[0] and next_norms and next_norms[0] in norms[1:-1]:
        return ("words", len(mine) - 1)
    return None


def _earlier_at(of_source, src, spans, start, end):
    """The timeline time words said at `start`-`end` of `src` would play at, though no item plays them: the start of the
    next played word of that file after them, else the end of the last one before. `spans`: the file's played words'
    (start, end) in source seconds, sorted. None when no played word of the file is on the timeline."""
    after = next((s for s, _ in spans if s >= end - 1e-6), None)
    t = of_source(src, after) if after is not None else None
    if t is None:
        before = [(s, e) for s, e in spans if e <= start + 1e-6]
        # from the word's start (its end can sit on its item's out point, which maps to no time), then its length
        t0 = of_source(src, before[-1][0]) if before else None
        t = None if t0 is None else t0 + (before[-1][1] - before[-1][0])
    return None if t is None else round(t, 3)


_TAG = re.compile(r"\s\[(?:(\d+(?:\.\d+)?)(?:\s([^\[\]]*))?|(earlier))\]\s*$")


PLAN_HASH_LINE = "<!-- plan hash - -->"
_HASH_RE = re.compile(r"<!-- plan hash ([0-9a-f]{12}) -->")


def _seal(text):
    """The plan with its own hash in it, so a later run can tell an unedited plan from an edited one."""
    h = hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]
    return text.replace(PLAN_HASH_LINE, f"<!-- plan hash {h} -->", 1)


def _unedited(text):
    """The plan is as cut wrote it: its sealed hash still matches."""
    m = _HASH_RE.search(text)
    if not m:
        return False
    return hashlib.sha256(text.replace(m.group(0), PLAN_HASH_LINE, 1).encode("utf-8")).hexdigest()[:12] == m.group(1)


def _plan_hash(text):
    """The hash of the plan as the apply reads it (tags gone): two plans that apply the same edit match."""
    return hashlib.sha256(_untagged(text)[0].encode("utf-8")).hexdigest()[:12]


def _plan_meta(text):
    """(language, max-pause, breath, silence threshold) from a plan's second comment, or Nones (breath: None in a
    plan without it; a plan made before the threshold was recorded was made at the default)."""
    for raw in text.splitlines()[:4]:
        m = re.match(r"^<!--\s*montaj cut plan v[12] · language (\S+) · max-pause (\d+(?:\.\d+)?)"
                     r"(?: · breath (\d+(?:\.\d+)?))?(?: · silence (-?\d+(?:\.\d+)?))?(?: · over [0-9a-f]+)?\s*-->\s*$",
                     raw.strip())
        if m:
            return (m.group(1), float(m.group(2)), (float(m.group(3)) if m.group(3) else None),
                    float(m.group(4)) if m.group(4) else SILENCE_THRESHOLD_DB)
    return None, None, None, None


def _untagged(text):
    """The plan as speech_edit reads it: the [time label] tags gone. Returns (text, {why: rows left in Unused}), not
    counting the earlier ones."""
    out, section, why_left = [], None, {}
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("## "):
            section = s[3:].strip().lower()
        m = _TAG.search(raw) if (s and not s.startswith(("<!--", "#", "--"))) else None
        if m:
            why = ((m.group(2) or "").split() or [""])[0]
            if section == "unused" and why and not why.endswith("?") and why != "earlier":
                why_left[why] = why_left.get(why, 0) + 1
            raw = raw[:m.start()]
        out.append(raw)
    return "\n".join(out) + "\n", why_left


def _read_plan(value, project_dir):
    """The plan text: the path of a plan file inside the project folder, or the plan itself."""
    if value.lstrip().startswith("<!--"):
        return value
    path = os.path.abspath(_resolve(value, project_dir))
    if not write_places.within(write_places.real(path), write_places.real(project_dir)) or not os.path.isfile(path):
        fail("invalid_params", "plan must be the plan's text, or the path of a plan file in the project folder")
    with open(path, encoding="utf-8") as f:
        return f.read()


def _write_plan(project_path, project_id, text):
    """Write cut-plan.md in the project folder."""
    project_dir = os.path.dirname(project_path)
    out_path = os.path.join(project_dir, PLAN_FILE)

    def write():
        """A plan already there that cut wrote and nobody edited is replaced. An edited one (or a link) is kept:
        as cut-plan.prev.md, or, when that holds another edit, as cut-plan.prev-<UTC time>.md, so no edit is
        lost. The new plan lands by a rename of a new temp file, so a link at either name is replaced, never
        followed. Returns the path an edited plan was kept at, or None."""
        kept_at = None
        if os.path.lexists(out_path):
            old = None
            if not os.path.islink(out_path) and os.path.isfile(out_path):
                with open(out_path, encoding="utf-8", errors="replace") as f:
                    old = f.read()
            if old == text:
                return None
            if old is None or not _unedited(old):
                kept_at = os.path.join(project_dir, PREV_PLAN_FILE)
                if os.path.lexists(kept_at):
                    prev = None
                    if not os.path.islink(kept_at) and os.path.isfile(kept_at):
                        with open(kept_at, encoding="utf-8", errors="replace") as f:
                            prev = f.read()
                    if prev != old:
                        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
                        kept_at = os.path.join(project_dir, f"cut-plan.prev-{stamp}.md")
                os.replace(out_path, kept_at)
        tmp = os.path.join(project_dir, f"{PLAN_FILE}.tmp-{os.getpid()}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            os.replace(tmp, out_path)
        finally:
            if os.path.lexists(tmp):
                os.remove(tmp)
        return kept_at
    return out_path, write()


# ── the answer ───────────────────────────────────────────────────────────────

def _capped(lines, cap):
    out, size = [], 0
    for n, line in enumerate(lines):
        if size + len(line.encode()) + 1 > cap:
            out.append(f"... {len(lines) - n} more")
            break
        out.append(line)
        size += len(line.encode()) + 1
    return "\n".join(out)


def _sums(final, track_id):
    _, track = _track(normalize_tracks(final), track_id)
    kept_s = sum(max(0.0, float(it.get("end", 0)) - float(it.get("start", 0))) for it in _media(track))
    duration = max((float(it.get("end", 0)) for it in track["items"]), default=0.0)
    return round(kept_s, 2), round(duration, 2)


def _layers(flagged):
    """{kind: n} of what the cut does to the other layers (overlay_removed, caption_removed, ...)."""
    out = {}
    for f in flagged or []:
        kind = f.get("kind", "")
        if kind.startswith(LAYER_FLAGS):
            out[kind] = out.get(kind, 0) + 1
    return out


def _audio_warnings(flagged):
    """One line for each audio track (music, an sfx, a bed) the cut moved or clipped. A cut never removes one:
    only the person or the AI deletes audio, so the answer names each, to check."""
    out = []
    for f in flagged or []:
        kind, iid = f.get("kind"), f.get("id")
        if kind == "audio_moved":
            out.append(f"Audio track {iid} moved from {f.get('from', 0):.2f} s to {f.get('to', 0):.2f} s: the cut "
                       "took its moment. Check it still fits, or delete it.")
        elif kind == "audio_clipped" and f.get("minimum"):
            out.append(f"Audio track {iid} would have ended before it starts: kept at {f.get('seconds', 0):.2f} s. "
                       "Check its length.")
        elif kind == "audio_clipped":
            out.append(f"Audio track {iid} was clipped by the cut. Check it still fits.")
    return out


def _scene3d(flagged):
    """Each 3D item a cut fell inside: {id, removed: [[from, to] scene seconds]}, to retime its keys by one warp; one
    whose kept stretches the edit moved apart also gives `map` ([[scene from, scene to, item time]]) and reordered."""
    out = []
    for f in flagged or []:
        if f.get("kind") == "scene3d_timing":
            out.append({"id": f.get("id"), "removed": f.get("removed")})
        elif f.get("kind") == "scene3d_reordered":
            out.append({"id": f.get("id"), "removed": f.get("removed"), "map": f.get("map"), "reordered": True})
    return out


def _tracks_rev(project, source="video"):
    """The revision a cut records of what it wrote: the tracks, and with speech from audio, the audio too."""
    tracks = normalize_tracks(copy.deepcopy(project)).get("tracks")
    if source == "video":
        return project_revisions.revision_of(tracks)
    return project_revisions.revision_of({"tracks": tracks, "audio": project.get("audio")})


def _marker(mode, kept, removed, duration, max_pause, written, plan_stamp, plan_hash=None, source="video"):
    """The record of a cut. tracksRev: the revision of what it wrote (`written`, as written), to tell a later
    change; planStamp: the stamp of the plan it applied, so the same plan is not applied twice; source: where its
    speech was ("video", or "audio" for an audio lane or the voiceover, §558)."""
    out = {"at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "maxPause": max_pause,
           "stepVersion": STEP_VERSION, "mode": mode, "kept": kept, "removed": removed,
           "duration": duration, "tracksRev": _tracks_rev(written, source), "planStamp": plan_stamp,
           "planHash": plan_hash}
    if source != "video":
        out["source"] = source
    out["sources"] = _sources_key(written)
    return out


def _has_clips(project, track_id):
    """Whether the speech track has footage to cut. A pending project's 0/0 placeholders (project creation's
    clips, before anyone opened it) count, since an AI plans on a project the person has not opened. After the
    status leaves pending, a clip counts only if it has length: "Edit it yourself" drops the placeholders."""
    track = next((t for t in normalize_tracks(copy.deepcopy(project)).get("tracks", []) if t.get("id") == track_id), None)
    if track is None:
        return False
    items = _media(track)
    if project.get("status") == "pending":
        return bool(items)
    return any(float(it.get("end", 0)) > float(it.get("start", 0)) for it in items)


def _spine(project, project_dir, words=False, clips=None):
    """§590: (project, spine ids, ids left out). A project with no clip on any track has the talking-head spine
    built in memory: its video sources on the first track, as project creation laid them before §590, so the plan
    rows every take of every line; only the cut that applies writes it. words (after transcription): a source whose
    words do not look like speech (b-roll) is left out, unless none does. Any other project is returned as it is."""
    sources = [s for s in _picked(project, clips) if s.get("type", "video") == "video"]
    out = normalize_tracks(copy.deepcopy(project))
    if not sources or any(_media(t) for t in out.get("tracks", [])):
        return project, frozenset(), []
    items = [{**{k: v for k, v in s.items() if k not in ("inPoint", "outPoint")}, "start": 0.0, "end": 0.0}
             for s in sources]
    left = []
    if words:
        speech = [it for it in items if _speechy(it, project_dir)]
        if speech:
            left, items = [it["id"] for it in items if it not in speech], speech
    if not out.get("tracks"):
        out["tracks"] = [{"id": "trk-0", "items": []}]
    out["tracks"][0]["items"] = items
    return out, frozenset(it["id"] for it in items), left


def _speechy(it, project_dir):
    """Whether a source's transcript reads as speech over the whole source (the mechanical pass's b-roll test)."""
    r = _resolved(it, project_dir)
    sidecar = sidecar_for(r)
    raw = load_words(sidecar) if sidecar else []
    if not raw:
        return False
    inside = [{"text": w.text, "start": w.start, "end": w.end} for w in raw]
    span = max(float(it.get("sourceDuration") or get_duration(r["src"])), 1e-6)
    return not (_made_up(inside) or _hardly_speech(inside, span))


def _left_out(left):
    return f"left {', '.join(left)} out of the cut: {'its' if len(left) == 1 else 'their'} words do not look like speech (b-roll?)"


def _already_cut(project):
    m = project[MARKER_KEY]
    out = {"project": project.get("id"), "mode": "already-cut", "cutAt": m.get("at"),
           "kept": m.get("kept"), "removed": m.get("removed"), "duration": m.get("duration"),
           "note": "Already cut. Pass recut to cut it again."}
    if m.get("tracksRev") and m["tracksRev"] != _tracks_rev(project, m.get("source") or "video"):
        out["changedSince"] = True
        out["note"] = "Already cut, and the timeline changed since. Pass recut to cut it again."
    return out




def _picked(project, clips):
    """The project's sources `clips` (ids, comma separated) names, in the order named; all of them when it is None.
    An id that is no source is refused with the ids there are."""
    srcs = [s for s in project.get("sources") or [] if isinstance(s, dict) and s.get("id") and s.get("src")]
    if clips is None:
        return srcs
    ids = [c.strip() for c in clips.split(",") if c.strip()]
    by_id = {s["id"]: s for s in srcs}
    bad = [i for i in ids if i not in by_id]
    if bad or not ids:
        fail("invalid_params", f"clips names no source {', '.join(bad) or '(none)'}; the sources: {', '.join(by_id) or 'none'}.")
    return [by_id[i] for i in ids]


def _sources_key(project):
    """What the project's sources are, for telling a changed set: each one's id and file."""
    return sorted(f"{s['id']}={s['src']}" for s in project.get("sources") or [] if isinstance(s, dict) and s.get("id"))


def _as_originals(key):
    """A _sources_key by the files its clips were converted from: a conversion leaves the sources what they were."""
    return sorted(f"{i}={original_of(src)}" for i, _, src in (str(k).partition("=") for k in key))


def _unplaced(project, project_dir):
    """The ids of sources with no clip or audio item playing their file (a converted clip's is the one it was made from)."""
    def file(src):
        return os.path.realpath(original_of(_resolve(src, project_dir)))
    played = {file(it["src"]) for t in normalize_tracks(copy.deepcopy(project)).get("tracks", [])
              for it in _media(t) if isinstance(it.get("src"), str)}
    audio = (project.get("audio") or {}).get("tracks") if isinstance(project.get("audio"), dict) else None
    played |= {file(a["src"]) for a in audio or [] if isinstance(a, dict) and isinstance(a.get("src"), str)}
    return [s["id"] for s in _picked(project, None) if file(s["src"]) not in played]


def _stands(project, recut):
    """Whether the project's cut marker stands: it is there, a recut was not asked for, and the sources are the ones
    it was made from (a marker with no record of them, from before, stands)."""
    m = project.get(MARKER_KEY)
    if not isinstance(m, dict) or recut:
        return False
    return m.get("sources") is None or _as_originals(m["sources"]) == _as_originals(_sources_key(project))


def _over(project):
    """The cut the project carries, as a hash of its marker's string fields (None with no marker): a plan made over it
    says so in its header. Each cut writes a new `at`, so a plan over an earlier cut never matches; a number re-saved
    as another spelling (1.0 as 1) changes nothing."""
    m = project.get(MARKER_KEY)
    if not isinstance(m, dict):
        return None
    ids = [str(m.get(k)) for k in ("at", "planStamp", "planHash", "tracksRev")]
    return hashlib.sha256(json.dumps(ids).encode()).hexdigest()[:12]


_OVER_RE = re.compile(r" · over ([0-9a-f]+)\s*-->\s*$")


def _waiting(project, project_dir):
    """§692: the stamp of cut-plan.md when it was made over the cut the project carries and is not applied yet (a
    recut's), else None. A plain cut plans it again on that same base, so a plan made stale (a transcript written
    again) is never stuck behind "Already cut". A plan made before that cut (the first pass's) is not one: planning
    again would cut the cut's output twice."""
    over = _over(project)
    path = os.path.join(project_dir, PLAN_FILE)
    if over is None or os.path.islink(path) or not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8", errors="replace") as f:
        head = [f.readline().strip() for _ in range(2)]
    if not any((m := _OVER_RE.search(ln)) and m.group(1) == over for ln in head):
        return None
    sil, speech = _SILENCE_HEADER.match(head[0]), speech_text._HEADER_RE.match(head[0])
    return sil.group(2) if sil else speech.group(2) if speech else None


def _audio_spine(project, project_dir, clips=None):
    """§661: (project, whether it was built). A project with no clip on any track and no audio item whose sources are
    audio (a voiceover's takes) has them in memory as one narration on lane 0, back to back in the order named, so
    the cut plans them and writes them as audio, with no video to carry them. Any other project comes back as it is."""
    out = normalize_tracks(copy.deepcopy(project))
    audio = out.get("audio") if isinstance(out.get("audio"), dict) else {}
    if any(_media(t) for t in out.get("tracks", [])) or any(isinstance(a, dict) and a.get("src") for a in audio.get("tracks") or []):
        return project, False
    srcs = [s for s in _picked(project, clips) if s.get("type") == "audio"]
    if not srcs:
        return project, False
    items, at = [], 0.0
    for s in srcs:
        dur = round(get_duration(_resolve(s["src"], project_dir)), 6)
        items.append({"id": s["id"], "type": "voiceover", "lane": 0, "src": s["src"], "start": round(at, 6),
                      "end": round(at + dur, 6), "inPoint": 0.0, "outPoint": dur, "volume": 1})
        at += dur
    out["audio"] = {**audio, "tracks": [*(audio.get("tracks") or []), *items]}
    return out, True


# ── the run ──────────────────────────────────────────────────────────────────

def _build(project_path, project_dir, disk, track_id, language, warnings, max_pause=None, breath=speech_energy.BREATH_S,
           threshold=SILENCE_THRESHOLD_DB):
    """The base: the disk project with the mechanical pass on its speech track, in memory, and everything the
    plan and its apply need. Deterministic for the same project, transcripts, max-pause and breath, so an apply
    rebuilds the base the plan was made from. b["held"]: the silences kept whole for the overlays (D2)."""
    # The base starts from the origin: fresh clips already laid over their whole source, as jump_cut lays them,
    # so a clip the mechanical pass leaves whole still has a window speech_text can read.
    origin = _origin(disk, track_id, project_dir)
    work = copy.deepcopy(origin)
    ti, track = _track(work, track_id)
    b = {"work": work, "ti": ti, "before_s": _seconds(track, project_dir),
         "origin": origin, "lineage": {}, "d": None, "fillers": 0,
         "refiner": speech_energy.Refiner(max_pause, breath, _filler_test(language)),
         "filler_spans": {}, "held": []}
    has_words = any((sc := sidecar_for(_resolved(it, project_dir))) and load_words(sc) for it in _media(track))
    if has_words:
        is_filler = _filler_test(language)
        b["whole"] = set()
        at, _ = _timer(origin, work, ti, b["lineage"])
        b["fillers"], w = _mechanical(work, project_path, ti, project_dir, rm_fillers.filler_matcher(language),
                                      b["lineage"], b["whole"], b["filler_spans"], b["refiner"],
                                      _layer_guard(b, at), b["held"])
        b["refiner"].whole = b["whole"]          # clips kept whole: tidy leaves their pieces as they are
        warnings += w
        warnings += _silence_cut(work, project_path, ti, project_dir, b["lineage"], untranscribed_only=True,
                                 threshold=threshold)
        d = speech_text.derive(work, project_dir, track_id, refiner=b["refiner"])   # words where the audio is
        units, trailing = _units(d, is_filler)
        for u, rows, _ in units:
            # a clip kept whole (b-roll): its made-up words are never a take, a loser or a suggestion
            u.fixed = bool(rows) and all(r.item_ids and r.item_ids[0] in b["whole"] for _, r in rows)
        _faint(b["refiner"], d, units)
        # a tail goes on the audio's evidence only (every word inaudible), never on a word's length (B2)
        _mark_made_up_tails(units, d.inaudible, durations=False)
        if units:
            b.update(d=d, units=units, trailing=trailing)
            if language.split("-")[0].lower() in NON_SPACED:
                b["sel"] = Selection(kept=list(range(len(units))), sections=[[i] for i in range(len(units))])
                b["labels"] = {}
                warnings.append(f"takes are not chosen for {language}: only silences and fillers are cut")
            else:
                b["sel"] = select([u for u, _, _ in units], is_filler)
                b["labels"] = _labels(b, units, is_filler)
            b["gone"] = _silent(b, units)
            return b
    # no usable speech: waveform_trim keeps on a fresh copy
    work = copy.deepcopy(origin)
    b.update(work=work, lineage={}, fillers=0)
    warnings += _silence_cut(work, project_path, b["ti"], project_dir, b["lineage"], threshold=threshold)
    return b


FAINT_SHARE = 1 / 3         # a take this share of whose words are offered or inaudible never wins over an audible one


def _faint(ref, d, units):
    """P3-2: a unit whose words the energy pass offers (under the speech floor) or finds inaudible, FAINT_SHARE of
    them or more, is faint: lib/take_select never keeps it over a take of the same words that is heard."""
    low = {(d.letters[src], i) for src, idx in ref.quiet_words.items() if src in d.letters for i in idx} | d.inaudible
    for u, rows, _ in units:
        keys = [(_line_key(r.line)[0], w.idx) for _, r in rows for w in r.words if norm(w.text)]
        u.faint = bool(keys) and sum(1 for k in keys if k in low) >= FAINT_SHARE * len(keys)


def _labels(b, units, is_filler):
    """{unit: [(label, word positions or None for the whole unit, other unit or None)]}: what the take rules
    (lib/take_select, and its phrase rules on each take) would question, as labels only (PL89: the agent picks; the
    plan removes nothing for them). A retake or false start names the take the rules would keep."""
    sel, out = b["sel"], {}

    def add(ui, why, span, other):
        label = (_SPAN_LABEL if span else _LABEL).get(why.rstrip("?"))
        if label is None or units[ui][0].fixed:
            return
        # a noise? label names no other take: it is about the sound under the words
        entry = (label, frozenset(span) if span else None, other if other != ui and label != "noise?" else None)
        if entry not in out.setdefault(ui, []):
            out[ui].append(entry)
    section_of = {ui: s for s, sec in enumerate(sel.sections) for ui in sec}
    for ui in sel.losers:
        s = section_of.get(ui)
        add(ui, sel.why.get(ui, "retake"), None, sel.partner.get(ui, sel.kept[s] if s is not None else None))
    for ui, pos in sel.drop.items():
        add(ui, sel.why.get(ui, "repeat"), pos, None)
    # the phrase rules, on the words of every take the rules keep (times as the take rules read them)
    times = [[speech_text.take_span(b["d"], _line_key(r.line)[0], w) for _, r in rows for w in r.words]
             for _, rows, _ in units]
    drops, offers = phrase_retakes([u for u, _, _ in units], sel, is_filler, times, pairs=[])
    for ui, pos in drops.items():
        add(ui, "repeat", pos, None)
    for ui, span, why in list(sel.suggest) + list(offers):
        add(ui, why, span, sel.partner.get(ui))
    for ui, entries in out.items():
        # a whole-take label that names its other take says all a bare one would
        named = {lb for lb, span, other in entries if span is None and other is not None}
        out[ui] = [e for e in entries if not (e[1] is None and e[2] is None and e[0] in named)]
    return out


def _silent(b, units):
    """{(letter, word index): why} of words in the base's rows with no audible frame (lib/speech_energy): the silence
    takes them (why noise when their only sound is no voice, §577; else inaudible). A clip kept whole (b-roll) keeps
    its words."""
    out = {}
    for u, rows, _ in units:
        if u.fixed:
            continue
        for _, r in rows:
            for w in r.words:
                key = (_line_key(r.line)[0], w.idx)
                if key in b["d"].inaudible:
                    out[key] = _silent_why(b, key)
    return out


def _noise_keys(ref, d):
    """{(letter, word index)}: the inaudible words whose sound is no voice (lib/speech_energy, lib/voice: §577)."""
    return {(d.letters[src], i) for src, idx in getattr(ref, "noise", {}).items() if src in d.letters for i in idx}


def _silent_why(b, key):
    """The tag of a word removed on the audio's evidence: noise when its sound is no voice (§577), else inaudible."""
    return "noise" if key in _noise_keys(b.get("refiner"), b["d"]) else "inaudible"


def _kept_silent_notes(b, plain):
    """Notes for the rows of ## Cut that keep a word the silence took (no voice, or no sound, under it): the apply
    never refuses them (PL89), it says what each will do. A word of a clip kept whole (b-roll) plays as it is."""
    from lib.speech_align import align_row
    d = b.get("d")
    if d is None:
        return []
    noise = _noise_keys(b.get("refiner"), d)
    silent = set(b.get("gone", {})) | set(getattr(d, "inaudible", ())) | noise
    silent -= {(_line_key(r.line)[0], w.idx) for u, rows, _ in b.get("units", ()) if u.fixed for _, r in rows
               for w in r.words}
    out = []
    for row in speech_text.parse(plain)[1]:
        if row.kind != "speech" or not row.tokens or row.line not in d.lines:
            continue
        words = d.lines[row.line].words
        hit = [words[p] for p in align_row(row.line, row.tokens, d.lines) if (row.letter, words[p].idx) in silent]
        if hit:
            said = " ".join(w.text for w in hit)
            what = "no voice" if all((row.letter, w.idx) in noise for w in hit) else "no sound"
            out.append(f'{row.line} keeps "{said}", with {what} under it: it plays as silence, or not at all.')
    return out


def _spans(project, ti, project_dir):
    """{source: [(inPoint, outPoint)]} of the media items of track ti."""
    out = {}
    for it in _media(normalize_tracks(copy.deepcopy(project))["tracks"][ti]):
        if "inPoint" in it and "outPoint" in it:
            out.setdefault(_resolve(it["src"], project_dir), []).append((float(it["inPoint"]), float(it["outPoint"])))
    return out


def _minus(a, b):
    """The parts of intervals a not in intervals b."""
    if not b:
        return list(a)
    back = [(s1, e1) for s1, e1 in b if e1 < s1]          # a window that ends before it starts: it leaves both its sides
    b = sorted((s1, e1) for s1, e1 in b if s1 <= e1)
    beside, out = near(b), []
    for s0, e0 in a:
        cur, at = [], s0
        for s1, e1 in (b[n] for n in beside(s0, e0)):
            cur.append((at, min(e0, s1)))
            at = max(at, e1)
        cur = [p for p in (*cur, (at, e0)) if p[1] - p[0] > 1e-6]
        for s1, e1 in back:
            cur = [p for x0, x1 in cur for p in ((x0, min(x1, s1)), (max(x0, e1), x1)) if p[1] - p[0] > 1e-6]
        out += cur
    return out


def _removed_by(b, final, project_dir):
    """Seconds the cut removes, by cause: fillers (the filler words the mechanical pass cut) and silence (the rest of
    the mechanical pass: layer 1's silences over max-pause cut to their breaths, the sound before a clip's first word
    and after its last, every silence of a clip with no transcript; and what the apply trims of the plan's rows).
    Plus the count of words the silence took (no sound or no voice under them). `final` may be the result as lifted
    (speech of an audio lane put in a track): only its track ti is read."""
    d, ti = b["d"], b["ti"]
    origin, base, after = (_spans(p, ti, project_dir) for p in (b["origin"], b["work"], final))
    out = {"fillers": 0.0, "silence": 0.0}
    for src, iv in origin.items():
        mech = _minus(iv, base.get(src, []))
        filler = sum(max(0.0, min(e, e1) - max(s0, s1)) for s0, e in mech for s1, e1 in b.get("filler_spans", {}).get(src, []))
        total = sum(e - s0 for s0, e in mech)
        out["fillers"] += min(filler, total)
        out["silence"] += total - min(filler, total) + sum(e - s0 for s0, e in _minus(base.get(src, []), after.get(src, [])))
    rows = {(_line_key(r.line)[0], w.idx) for _, urows, _ in b["units"] for _, r in urows for w in r.words}
    silent = set(b["gone"]) | {k for k in getattr(d, "inaudible", ()) if k not in rows}
    return {k: round(v, 2) for k, v in out.items()}, len(silent)


BREATH_MIN_S = 0.02
SETTLE_ROUNDS = 4           # plan, preview, settle: slivers and a repeat the apply would play the other copy of
INAUDIBLE_WARN_SHARE = 0.2  # warn when a clip loses this share of its words (and INAUDIBLE_WARN_WORDS) as inaudible
INAUDIBLE_WARN_WORDS = 3


def _layer_guard(b, at):
    """guard(item id, source start, source end) for the mechanical pass (D2): a layer (an item of any other track)
    starts inside that span of the speech item, on the timeline as it is now. None when there are no layers."""
    import bisect
    origin, ti = b["origin"], b["ti"]
    starts = sorted(float(it["start"]) for i, t in enumerate(origin.get("tracks", [])) if i != ti
                    for it in t.get("items", []) if isinstance(it.get("start"), (int, float)))
    if not starts:
        return None

    def guard(item_id, s0, s1):
        t0, t1 = at(item_id, s0), at(item_id, s1)
        k = bisect.bisect_right(starts, t0 + 1e-6)
        return k < len(starts) and starts[k] < t1 - 1e-6
    return guard


def _settle(b, res, project_dir):
    """Fold what the preview shows back into the plan, so the plan says what the apply plays: words of a sliver the
    apply drops (lib/speech_energy.tidy: a piece with no voiced frame) go with the silence, listed under ## Unused
    (never a heard word: R3-B2). True when the plan must be made again."""
    d, gone = b["d"], b["gone"]
    rows = {(_line_key(r.line)[0], w.idx) for u, urows, _ in b["units"] if not u.fixed for _, r in urows
            for w in r.words}
    src_of = {letter: src for src, letter in d.letters.items()}
    again = False
    for f in res.get("flagged") or []:
        if f.get("kind") != "sliver":
            continue
        heard = b["refiner"].heard.get(src_of.get(f["letter"]), set())
        for idx in f.get("idx", ()):
            key = (f["letter"], idx)
            if idx not in heard and key in rows and key not in gone:
                gone[key] = _silent_why(b, key)
                again = True
    return again


def _plan_warnings(b, final, project_dir, held):
    """What the plan's answer warns, measured on the preview (after every pass): a clip that keeps under LOSES_MOST of
    its length, a clip that loses many words to the silence (no sound or no voice under them), pauses kept for the
    overlays (D2)."""
    out, ti = [], b["ti"]
    after = {src: (spans, near(spans)) for src, spans in _spans(final, ti, project_dir).items()}
    for it in _media(b["origin"]["tracks"][ti]):
        if "inPoint" not in it or it["id"] in b.get("whole", ()):
            continue
        src, lo, hi = _resolve(it["src"], project_dir), float(it["inPoint"]), float(it["outPoint"])
        if hi - lo <= 0:
            continue
        spans, beside = after.get(src, ([], near([])))
        kept = sum(max(0.0, min(e, hi) - max(s0, lo)) for s0, e in (spans[n] for n in beside(lo, hi)))
        if kept < LOSES_MOST * (hi - lo):
            out.append(f"{it['id']} keeps only {round(100 * kept / (hi - lo))}% of its length")
    d = b["d"]
    rows = {(_line_key(r.line)[0], w.idx) for u, urows, _ in b["units"] if not u.fixed for _, r in urows
            for w in r.words}
    lost, total = {}, {}
    for lt, _ in rows | set(getattr(d, "inaudible", ())):
        total[lt] = total.get(lt, 0) + 1
    for lt, _ in set(b["gone"]) | {k for k in getattr(d, "inaudible", ()) if k not in rows}:
        lost[lt] = lost.get(lt, 0) + 1
    names = {letter: os.path.basename(src) for src, letter in d.letters.items()}
    for lt, n in sorted(lost.items()):
        if n >= INAUDIBLE_WARN_WORDS and n >= INAUDIBLE_WARN_SHARE * total.get(lt, 1):
            out.append(f"{names.get(lt, lt)} loses {n} of {total[lt]} words to the silence: check ## Unused")
    if held:
        out.append(f"kept {len(held)} pause(s) where an overlay starts, so no two overlays meet: {', '.join(held[:8])}")
    return out


def _piece_warnings(d, flagged, slivers=True):
    """What tidy (lib/speech_energy) did to the kept pieces, for an answer: islands it kept short (a heard word it
    could not join or widen, P3-1) and, with `slivers`, short pieces of no heard word it dropped (R3-B2)."""
    line_of = {(_line_key(ln.id)[0], w.idx): ln.id for ln in d.lines.values() for w in ln.words}
    out = []
    for kind, say in (("island", "kept {n} short piece(s) with a heard word, under {s:.2f} s: {w}"),
                      ("sliver", "dropped {n} short piece(s) with no heard word: {w}"),
                      ("wordless", "dropped {n} short piece(s) of sound with no word: {w}")):
        if kind == "sliver" and not slivers:
            continue
        hits = [f for f in flagged or [] if f.get("kind") == kind]
        if hits:
            where = [f"{f['letter']} at {f['at']:.2f} s" if kind == "wordless" else
                     f"{line_of.get((f['letter'], (f.get('idx') or [None])[0]), f['letter'])} {f['seconds']:.2f} s"
                     for f in hits]
            out.append(say.format(n=len(hits), s=speech_energy.ISLAND_S, w=", ".join(where[:8])))
    return out


def _layer1_warnings(b):
    """What layer 1 says for an answer: pieces of sound with no word it dropped (L-B4), and a room so loud its pauses
    can't be trimmed (review B should-fix 2)."""
    ref, out = b["refiner"], []
    letters = b["d"].letters if b.get("d") is not None else {}
    hits = [f"{letters.get(src, os.path.basename(src))} at {a:.2f} s" for src, iv in ref.dropped.items() for a, _ in iv]
    if hits:
        out.append(f"dropped {len(hits)} short piece(s) of sound with no word: {', '.join(hits[:8])}")
    for src, speech, room in ref.loud_room():
        out.append(f"the room is loud in {os.path.basename(src)} ({speech - room:.0f} dB under the speech): its pauses "
                   "can't be trimmed")
    return out


def _played_mismatch(b, res, project_dir, text):
    """The plan's kept words (every row's words less those the silence took, in source words) against what its preview
    plays: the words that play but the plan does not keep, and the kept ones that do not play. Returns a short
    description of the first mismatch, or None. A note, never a refusal (PL89)."""
    d, gone = b["d"], b["gone"]
    want = {(_line_key(r.line)[0], w.idx) for _, rows, _ in b["units"] for _, r in rows for w in r.words
            if norm(w.text)} - set(gone)
    d2 = speech_text.derive(res.get("_lifted", res["_project"]), project_dir, track=d.track_id, refiner=b["refiner"])
    letter_of = {d2.letters[src]: d.letters.get(src) for src in d2.letters}
    played = {(letter_of.get(_line_key(r.line)[0]), w.idx) for r in d2.cut if r.kind == "speech"
              for w in r.words if norm(w.text)}
    extra, missing = sorted(played - want), sorted(want - played)
    if extra or missing:
        return f"plays {extra[:3]} it does not keep, and keeps {missing[:3]} it does not play"
    return None


def _silence_stamp(b, track_id):
    items = b["work"]["tracks"][b["ti"]]["items"]
    rows = [[os.path.basename(original_of(it.get("src") or "")), it.get("inPoint"), it.get("outPoint"), it.get("start"), it.get("end")]
            for it in sorted(items, key=lambda x: float(x.get("start", 0)))]
    blob = json.dumps([track_id, rows], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode()).hexdigest()[:12]


def _silence_plan(b, track_id, title, marker, threshold=SILENCE_THRESHOLD_DB, over=None):
    _, track = _track(b["work"], track_id)
    rows = [f"-- {os.path.basename(it['src'])} {float(it.get('inPoint', 0)):.2f}-{float(it.get('outPoint', 0)):.2f} keep"
            for it in _media(track)]
    return _seal("\n".join([f"<!-- montaj cut plan v1 · silence · track {track_id} · stamp {_silence_stamp(b, track_id)} · "
                            f"marker {'yes' if marker else 'no'} · silence {threshold:.1f}"
                            + (f" · over {over}" if over else "") + " -->", PLAN_HASH_LINE, f"# {title}", "",
                            "No usable speech: this plan removes silences only. Apply it as it is.", "", "## Cut", "",
                            *rows]) + "\n")


_SILENCE_HEADER = re.compile(r"^<!--\s*montaj cut plan v1 · silence · track (\S+) · stamp (\S+) · marker (yes|no)"
                             r"(?: · silence (-?\d+(?:\.\d+)?))?(?: · over [0-9a-f]+)?\s*-->\s*$")


def _seams(items, words, cap=SEAMS_MAX):
    """Each join on the speech track where the cut skips words, changes source or cuts into a word, as
    '<timeline s> <the 3 words before> | <the 3 after>', ending ' (cuts a word)' when an edge falls inside a word. A join
    that only removed a silence between two words said one after the other is not listed. items: the speech track's
    items; words: {source: [(text, start, end)]} in source order, as the cut placed them."""
    played, beside = [], {key: near([(s, e) for _, s, e in ws]) for key, ws in words.items()}
    for it in sorted(items, key=lambda x: float(x.get("start", 0))):
        key = it.get("src") or it.get("normalizedSrc")
        ws = words.get(key)
        if not ws or "inPoint" not in it or "outPoint" not in it:
            continue
        a, b = float(it["inPoint"]), float(it["outPoint"])
        # a word plays when it lies in the window, however short, or overlaps it by more than SEAM_EDGE_S (a word
        # cut into): the overlap alone dropped a word whisper gave no length or less (§692: "That year," for "That
        # same year,")
        idx = [k for k, (_, s, e) in ((k, ws[k]) for k in beside[key](a, b))
               if a <= s <= e <= b and s < b or min(e, b) - max(s, a) > SEAM_EDGE_S]
        if idx:
            played.append((it, key, idx, a, b))
    flat, upto = [], []                  # every word that plays, and how many do up to the end of each item
    for _, key, idx, _, _ in played:
        flat += [words[key][k][0] for k in idx]
        upto.append(len(flat))
    out = []
    for n in range(len(played) - 1):
        (_, pk, pi, _, pb), (nit, nk, ni, na, _) = played[n], played[n + 1]
        inside = any(s + SEAM_EDGE_S < t < e - SEAM_EDGE_S for t, key in ((pb, pk), (na, nk))
                     for _, s, e in (words[key][k] for k in beside[key](t, t)))
        if not (inside or nk != pk or ni[0] > pi[-1] + 1 or ni[0] < pi[-1]):
            continue
        before, after = flat[max(0, upto[n] - 3):upto[n]], flat[upto[n]:upto[n] + 3]
        out.append(f"{float(nit.get('start', 0)):.2f} {' '.join(before)} | {' '.join(after)}"
                   + (" (cuts a word)" if inside else ""))
    return out if len(out) <= cap else out[:cap] + [f"... {len(out) - cap} more"]


def _seams_of(b, final, project_dir):
    """_seams of the cut's result (`final`, as lifted), on the words as the cut places them."""
    d2 = speech_text.derive(final, project_dir, track=b["d"].track_id, refiner=b["refiner"])
    src_of = {letter: src for src, letter in d2.letters.items()}
    words = {}
    for ln in d2.lines.values():
        src = src_of.get(_line_key(ln.id)[0])
        if src is not None:
            words.setdefault(src, []).extend(ln.words)
    words = {src: [(w.text, w.start, w.end) for w in sorted(ws, key=lambda w: w.idx)] for src, ws in words.items()}
    track = normalize_tracks(copy.deepcopy(final))["tracks"][b["ti"]]
    return _seams([speech_text._resolve(it, project_dir) for it in _media(track)], words)


def main():
    parser = argparse.ArgumentParser(description="Plan, then apply, a clean cut of a talking-head project")
    parser.add_argument("--project", required=True, help="Absolute path to project.json")
    parser.add_argument("--plan", default=None, help="Apply this plan: its text, or the path of the plan file")
    parser.add_argument("--max-pause", type=float, default=None,
                        help="The longest pause kept as it is, in seconds; a longer silence is cut to its breaths")
    parser.add_argument("--breath", type=float, default=speech_energy.BREATH_S,
                        help="Seconds of a silence over max-pause kept on each side of the sound")
    parser.add_argument("--silence-threshold", type=float, default=None,
                        help="The silence pass's level in dB (default -30), for clips with no transcript; lower for a quiet speaker")
    parser.add_argument("--model", default=DEFAULT_WHISPER_MODEL, choices=list(WHISPER_MODEL_CHOICES),
                        help="Whisper model for clips with no transcript")
    parser.add_argument("--language", default=None, help="The speaker's language (e.g. es), or 'auto' (the default)")
    parser.add_argument("--speech", default=None,
                        help="Where the speech is: auto (default), a video track id, audio:lane-<n>, audio:<type> or voiceover")
    parser.add_argument("--clips", default=None, help="Cut only these sources: their ids, comma separated")
    parser.add_argument("--recut", action="store_true", help="Plan again a project cut already cut")
    parser.add_argument("--detail", action="store_true", help="Also answer with the kept lines")
    args = parser.parse_args()

    project_path = os.path.abspath(args.project)
    if not os.path.isfile(project_path):
        fail("not_found", f"Project not found: {project_path}")
    project_dir = os.path.dirname(project_path)
    if not speech_units.valid_language(args.language):
        fail("invalid_params", "language is a code such as en, es, pt-BR, or auto.")
    lo, hi = SILENCE_THRESHOLD_RANGE
    if args.silence_threshold is not None and not lo <= args.silence_threshold <= hi:
        fail("invalid_params", f"silence-threshold is a level in dB from {lo:.0f} to {hi:.0f}.")
    with read_once():
        if args.plan is not None:
            _apply_plan(args, project_path, project_dir)
        else:
            _make_plan(args, project_path, project_dir)


def _make_plan(args, project_path, project_dir):
    first = _load(project_path)
    waiting = None if args.recut else _waiting(first, project_dir)   # §692: a waiting recut plan is planned again as one
    recut = args.recut or waiting is not None
    if _stands(first, recut):
        print(json.dumps(_already_cut(first), ensure_ascii=False))
        return
    changed = isinstance(first.get(MARKER_KEY), dict) and not args.recut and not _stands(first, False)
    # §558: the speech is a video track, an audio lane or the voiceover; an audio one is lifted into a track of its
    # own for the cut (lib/speech_source.py) and lowered back at the write
    spined, spine, _ = _spine(first, project_dir, clips=args.clips)
    aspine = False
    if not spine:
        spined, aspine = _audio_spine(first, project_dir, args.clips)
    key = speech_source.choose(spined, project_dir, args.speech)
    if spine and key != spined["tracks"][0]["id"]:
        spined, spine = first, frozenset()     # the spine is built for the video track cut, never under a narration
    first_l, lift = speech_source.lift(spined, key, project_dir)
    track_id = lift.track_id
    if not spine and not _has_clips(first_l, track_id):
        fail("no_clips", "No clips on the timeline. Place clips first (the footage is in the project's media), "
                         "then run cut.")
    _stem_clash(_track(first_l, track_id)[1], project_dir)
    transcribed, failed, warnings = _transcribe_missing(first_l, track_id, project_path, project_dir,
                                                        args.model, args.language or "auto")
    disk = _load(project_path)        # read again after the long part
    if _stands(disk, args.recut or _waiting(disk, project_dir) is not None) and not changed:     # another run cut it meanwhile
        print(json.dumps(_already_cut(disk), ensure_ascii=False))
        return
    disk_s, spine, left = _spine(disk, project_dir, words=True, clips=args.clips) if spine else (disk, spine, [])
    if aspine:
        disk_s, _ = _audio_spine(disk, project_dir, args.clips)
    disk_l, lift = speech_source.lift(disk_s, key, project_dir)
    if left:
        warnings.insert(0, _left_out(left))
    left_srcs = frozenset(_resolve(s["src"], project_dir) for s in disk.get("sources") or []
                          if isinstance(s, dict) and s.get("id") in left)
    language = _language(args.language, _track(disk_l, track_id)[1], project_dir)
    # PL89i: a phrase whisper heard once though it was said twice, heard again before the plan is built on it
    reheard = _rehear_slow(disk_l, track_id, project_dir, args.model, language)
    max_pause = args.max_pause if args.max_pause is not None else FEELS[DEFAULT_FEEL].max_pause
    breath = min(max(args.breath, BREATH_MIN_S), max_pause / 2)       # R2-Q3
    title = disk.get("name") or disk.get("id") or os.path.basename(project_dir)
    threshold = args.silence_threshold if args.silence_threshold is not None else SILENCE_THRESHOLD_DB
    b = _build(project_path, project_dir, disk_l, track_id, language, warnings, max_pause, breath, threshold)
    if waiting is not None and not changed and waiting == (b["d"].stamp if b["d"] is not None else _silence_stamp(b, track_id)):
        # the waiting plan still holds on this base (an apply with nothing to cut writes no marker): nothing to plan
        print(json.dumps(_already_cut(disk), ensure_ascii=False))
        return
    if args.silence_threshold is not None and b["d"] is not None:
        warnings.insert(0, THRESHOLD_SPEECH_WARNING)       # §577: it never reaches a clip with a transcript
    answer = {"project": disk.get("id"), "mode": "plan", "speech": key}
    notes = []
    if changed:
        left_out = _unplaced(disk, project_dir)
        notes.append("the sources changed since the cut: planned again"
                     + (f"; not on the timeline: {', '.join(left_out)}" if left_out else ""))

    if b["d"] is None:
        candidate, rep = _carried(b["origin"], b["work"], b["ti"], b["lineage"], project_dir)
        kept_s, duration = _sums(candidate, track_id)
        path, prev = _write_plan(project_path, disk.get("id"), _silence_plan(b, track_id, title, marker=not failed, threshold=threshold,
                                                                        over=_over(disk)))
        warnings[:0] = _audio_warnings(rep.get("flagged"))
        answer.update(plan=path, silence=True,
                      kept={"lines": 0, "seconds": kept_s},
                      removed={"seconds": (round(b["before_s"] - kept_s, 2) + 0.0)}, duration=duration,
                      layers=_layers(rep.get("flagged")),
                      note=("Transcription failed: the plan removes silences only." if failed else
                            "No usable speech: the plan removes silences only."))
    else:
        at, of_source = _timer(b["origin"], b["work"], b["ti"], b["lineage"])
        held = b["held"]
        for _ in range(SETTLE_ROUNDS + 1):        # the last round only checks the plan made after the others
            text, kept, unused, counts = _plan(b["d"], title, b["units"], b["trailing"], b["labels"], b["gone"], at,
                                               of_source, language, max_pause, project_dir, _filler_test(language),
                                               b.get("whole", frozenset()), breath, threshold,
                                               _noise_keys(b["refiner"], b["d"]), left_srcs, over=_over(disk))
            res = apply(project_path, _untagged(text)[0], preview=True, max_pause=max_pause, feel=DEFAULT_FEEL,
                        base=b["work"], base_of=disk, want_project=True, carry_from=b["origin"], lineage=b["lineage"],
                        guard_keys=(MARKER_KEY,) + _read_too(lift), refiner=b["refiner"], lower=_lower(lift))
            if not _settle(b, res, project_dir):
                break
        else:
            # PL89: a note, never a refusal; the apply's seams show what plays
            notes.append("cut could not settle its plan: each preview changed it again, so a row may say a word "
                         "the apply drops. Read the seams after applying.")
        wrong = _played_mismatch(b, res, project_dir, text)
        if wrong:
            notes.append(f"the plan may not play exactly what it says ({wrong}). Read the seams after applying.")
        lifted = res.get("_lifted", res["_project"])
        warnings[:] = [w for w in warnings if " keeps only " not in w] + _plan_warnings(b, lifted, project_dir, held) \
            + _piece_warnings(b["d"], res.get("flagged"), slivers=False) + _layer1_warnings(b)
        kept_s, duration = _sums(lifted, track_id)
        by_cause, silent = _removed_by(b, lifted, project_dir)
        path, prev = _write_plan(project_path, disk.get("id"), text)
        answer.update(plan=path, labels=counts, kept={"lines": len(kept), "seconds": kept_s},
                      removed={"fillers": b["fillers"], "seconds": (round(b["before_s"] - kept_s, 2) + 0.0),
                               "by": by_cause, "inaudible": silent},
                      duration=duration)
        answer["hardCuts"], answer["hardCutAt"] = res.get("hardCuts", 0), res.get("hardCutAt", [])
        answer["layers"] = _layers(res.get("flagged"))
        warnings[:0] = _audio_warnings(res.get("flagged"))
        if _scene3d(res.get("flagged")):
            answer["scene3d"] = _scene3d(res.get("flagged"))
        if args.detail:
            answer["keep"] = _capped([f"{i} {t:.1f} {txt}" for i, t, txt in kept], TEXT_CAP_BYTES)
        warnings += [w for w in res.get("warnings", []) if w not in warnings]
    if b["d"] is None:
        answer["next"] = f'Apply: cut with plan "{path}".'
    else:
        answer["next"] = (f'Pick the takes in the plan, write it back, then apply: cut with plan "{path}". Delete a '
                          "row (retake?, false-start?) or the words a tag names (repeat?, noise?) to take a label; "
                          "an untagged plan applies as it is." + (" A ## Unused row went with the silence: move it "
                                                                   "into ## Cut to keep it." if unused else ""))
    if prev:
        answer["previous"] = prev
    answer["transcribed"] = transcribed
    if reheard:
        answer["reheard"] = reheard        # phrases heard again: their words now hold the repeat whisper had missed
    if notes:
        answer["notes"] = notes
    if warnings:
        answer["warnings"] = warnings[:5]
    if b["d"] is not None:
        answer["text"] = text      # the whole plan, however long: a read for the rest costs the AI a turn (Sam, 2026-10-26)
    print(json.dumps(answer, ensure_ascii=False))


def _apply_plan(args, project_path, project_dir):
    text = _read_plan(args.plan, project_dir)
    disk = _load(project_path)
    first = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
    sil = _SILENCE_HEADER.match(first)
    if sil:
        track_id, plan_stamp = sil.group(1), sil.group(2)
    else:
        header, _ = speech_text.parse(text)
        track_id, plan_stamp = header["track"], header["stamp"]
    key = speech_source.key_of(track_id)
    marker = disk.get(MARKER_KEY)
    plan_hash = _plan_hash(text)
    if isinstance(marker, dict) and marker.get("planStamp") == plan_stamp and marker.get("planHash") == plan_hash:
        fail("already_applied", "This plan is already applied: there is nothing new in it to apply. "
                                "Edit it to change the cut.")
    disk_a, aspine = _audio_spine(disk, project_dir, args.clips)
    if speech_source.is_lifted(track_id) and not speech_source.has_source(disk_a, project_dir, key):
        fail("stale_plan", "The timeline changed since this plan was made. Run cut again for a new plan.")
    disk_s, spine, left = _spine(disk, project_dir, words=True, clips=args.clips)
    if spine and track_id != disk_s["tracks"][0]["id"]:
        disk_s, spine, left = disk, frozenset(), []
    if not spine and aspine:
        disk_s = disk_a
    disk_l, lift = speech_source.lift(disk_s, key, project_dir)
    _track(disk_l, track_id)
    plan_lang, plan_pause, plan_breath, plan_threshold = _plan_meta(text)
    language = args.language or plan_lang or "en"
    asked_pause = plan_pause if args.max_pause is None else args.max_pause
    pause_off = plan_pause is not None and abs(asked_pause - plan_pause) > 1e-6
    breath_off = (plan_breath is not None and args.breath != speech_energy.BREATH_S
                  and abs(min(max(args.breath, BREATH_MIN_S), asked_pause / 2) - plan_breath) > 1e-6)
    if pause_off or breath_off:
        # the plan was made with another max-pause or breath: its base is another (review A should-fix 4)
        fail("stale_plan", "This plan was made with another max-pause or breath. Run cut again with them, or apply "
                           "it without them (your edited plan is kept).")
    max_pause = plan_pause if plan_pause is not None else (
        args.max_pause if args.max_pause is not None else FEELS[DEFAULT_FEEL].max_pause)
    breath = plan_breath if plan_breath is not None else min(max(args.breath, BREATH_MIN_S), max_pause / 2)
    # The base is rebuilt as the plan was made: at the plan's own silence level (a plan made before the level was
    # recorded, at the default), never at a level passed now.
    if sil:
        threshold = float(sil.group(4)) if sil.group(4) else SILENCE_THRESHOLD_DB
    else:
        threshold = plan_threshold if plan_threshold is not None else SILENCE_THRESHOLD_DB
    if args.silence_threshold is not None and abs(args.silence_threshold - threshold) > 1e-6:
        # another level gives another base, so the plan's text would not say what the apply keeps
        fail("stale_plan", f"This plan was made at silence-threshold {threshold:g}. Run cut again at "
                           f"{args.silence_threshold:g}, or apply it without silence-threshold (your edited plan is kept).")
    warnings = [_left_out(left)] if left else []
    b = _build(project_path, project_dir, disk_l, track_id, language, warnings, max_pause, breath, threshold)
    stale = ("This plan was made before cut was updated, or the timeline changed. Run cut again (your edited plan "
             "is kept).")
    if not spine and not _has_clips(disk_l, track_id):
        stale += " There are no clips on the timeline now; place clips first."
    answer = {"project": disk.get("id"), "mode": "applied"}

    if sil:
        if b["d"] is not None or _silence_stamp(b, track_id) != plan_stamp:
            fail("stale_plan", stale)
        version, layers, final = _write_silence(project_path, project_dir, disk, b, track_id, max_pause,
                                                marker=sil.group(3) == "yes", warnings=warnings,
                                                plan_stamp=plan_stamp, plan_hash=plan_hash, lift=lift)
        wrote = "Nothing to cut." not in warnings
    else:
        if b["d"] is None or b["d"].stamp != plan_stamp:
            fail("stale_plan", stale)
        plain, why_left = _untagged(text)
        notes = _kept_silent_notes(b, plain)        # PL89: noted, never refused

        def mark(candidate):
            kept_s, duration = _sums(candidate, track_id)
            candidate[MARKER_KEY] = _marker(
                "speech", {"seconds": kept_s},
                {"lines": why_left, "fillers": b["fillers"], "seconds": (round(b["before_s"] - kept_s, 2) + 0.0)},
                duration, max_pause, lift.lower(candidate), plan_stamp, plan_hash, _source(lift))
            _start(candidate)
        res = apply(project_path, plain, preview=False, max_pause=max_pause, feel=DEFAULT_FEEL,
                    base=b["work"], base_of=disk, version_message=VERSION_MESSAGE, want_project=True, amend=mark,
                    carry_from=b["origin"], lineage=b["lineage"], refiner=b["refiner"], lower=_lower(lift),
                    # status is guarded when this write starts a pending project, so a status the person set
                    # meanwhile refuses the apply rather than being overwritten with draft.
                    guard_keys=(MARKER_KEY,) + _read_too(lift) + (("status",) if disk.get("status") == "pending" else ()))
        version = res.get("version")
        wrote = bool(res.get("applied"))
        answer["hardCuts"], answer["hardCutAt"] = res.get("hardCuts", 0), res.get("hardCutAt", [])
        final = res.get("_lifted", res["_project"])
        layers = _layers(res.get("flagged"))
        warnings[:0] = _audio_warnings(res.get("flagged"))
        warnings += _piece_warnings(b["d"], res.get("flagged")) + _layer1_warnings(b)
        if _scene3d(res.get("flagged")):
            answer["scene3d"] = _scene3d(res.get("flagged"))
        warnings += [w for w in res.get("warnings", []) if w not in warnings]
        answer["seams"] = _seams_of(b, final, project_dir)
        if notes:
            answer["notes"] = notes
    _, duration = _sums(final, track_id)
    if version:
        answer.update(version=VERSION_MESSAGE, duration=duration, undo=f'Restore the version "{VERSION_MESSAGE}".')
    elif is_own_repo(project_dir) and wrote:
        # nothing unsaved before the cut: the latest version already holds the project as it was
        answer.update(version="latest", duration=duration,
                      undo="Restore the latest version from before this cut: it holds the project as it was.")
    else:
        answer.update(version=None, duration=duration,
                      undo="No version was saved: undo in the editor." if wrote else "Nothing was written.")
    answer["layers"] = layers
    if warnings:
        answer["warnings"] = warnings[:5]
    print(json.dumps(answer, ensure_ascii=False))


def _start(project):
    """A pending project is started by the cut that applies: the same write sets it to draft. Not one whose workflow
    manages its own phases (an ai-broll storyboard): its recipe moves the status."""
    if project.get("status") == "pending" and not is_storyboard_stage(project):
        project["status"] = "draft"


def _lower(lift):
    """The apply's `lower` for a lifted source, None for a video track."""
    return lift.lower if lift.kind != "video" else None


def _read_too(lift):
    """Keys a lifted source reads besides the speech path's, guarded under the lock: a voiceover changed meanwhile
    refuses the apply (run cut again). Read, never written."""
    return ("voiceover",) if lift is not None and lift.kind != "video" else ()


def _source(lift):
    return "video" if lift.kind == "video" else "audio"


def _write_silence(project_path, project_dir, disk, b, track_id, max_pause, marker, warnings, plan_stamp,
                   plan_hash=None, lift=None):
    """The silence cut's write, with the speech path's guards: the other layers carried by the one map,
    validation, a version, and the locked stale check over every key it writes. A lifted source is
    lowered back before any of them (`lift`). Returns (version saved, layer flags, the result as lifted)."""
    candidate, rep = _carried(b["origin"], b["work"], b["ti"], b["lineage"], project_dir)

    def windows(project):
        return sorted((it["src"], round(float(it.get("inPoint", 0)), 3), round(float(it.get("outPoint", 0)), 3))
                      for it in _media(project["tracks"][b["ti"]]))
    if windows(candidate) == windows(b["origin"]):
        warnings.append("Nothing to cut.")
        return False, {}, b["origin"]
    kept_s, duration = _sums(candidate, track_id)
    lowered = lift.lower if lift is not None else (lambda p: p)
    if marker:
        # A cut after a failed transcription leaves no marker, so the real cut can still run once it works.
        candidate[MARKER_KEY] = _marker("silence", {"seconds": kept_s},
                                        {"seconds": (round(b["before_s"] - kept_s, 2) + 0.0)},
                                        duration, max_pause, lowered(candidate), plan_stamp, plan_hash,
                                        _source(lift) if lift is not None else "video")
    _start(candidate)
    lifted, candidate = candidate, lowered(candidate)
    speech_apply._validate(candidate)
    version = commit_version(project_dir, VERSION_MESSAGE)
    if not version and not is_own_repo(project_dir):
        warnings.append("no version saved: the project folder is not its own git repository")
    keys = ("tracks", "captions", "audio", "markers", "notes", MARKER_KEY)
    guard = keys + _read_too(lift)
    if candidate.get("status") != disk.get("status"):
        # Written in this same guarded write, and guarded too: a status the person changed since this read
        # refuses the apply (run cut again) rather than being overwritten with draft.
        keys = keys + ("status",)
        guard = guard + ("status",)
    save_project_changes(Path(project_path), disk, candidate, keys=keys, guard=guard)
    warnings[:0] = _audio_warnings(rep.get("flagged"))
    return version, _layers(rep.get("flagged")), lifted


if __name__ == "__main__":
    main()
