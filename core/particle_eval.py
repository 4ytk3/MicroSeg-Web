"""Offline evaluation of precomputed synthetic particle observations."""

import argparse
from bisect import bisect_right
from collections import Counter, defaultdict
from dataclasses import dataclass
from fractions import Fraction
from itertools import combinations
import json
import math
from pathlib import Path
from statistics import fmean, median
import sys


PROMPT_MODES = ("point", "box")
INTERACTION_MODES = (*PROMPT_MODES, "manual")
MODES = (*INTERACTION_MODES, "automatic")
UNITS = ("px", "nm")
MODALITIES = ("SEM", "TEM")
STOPPED = ("error", "timeout")
OPERABLE = ("candidate", "no_candidate", "empty")
OPERATIONS = ("additional_clicks", "box_respecifications", "candidate_selections", "manual_edits")
INPUT_LIMIT = 16 * 1024 * 1024
MAX_CONFIGURATIONS = 64
MAX_IDENTIFIER_LENGTH = 128
MAX_COMPARISONS = 256
MAX_PAIRED_TRIALS = 10_000
MAX_REPORT_ROWS = 10_000
MAX_MASK_PIXELS = 1_000_000
MAX_MATCH_WORK = 5_000_000


def require(condition, message):
    if not condition:
        raise ValueError(message)


def obj(value, label, fields=None):
    require(isinstance(value, dict), f"{label}: expected an object")
    if fields is None:
        for key in value:
            identifier(key, f"{label} key")
    else:
        require(value.keys() <= set(fields.split()), f"{label}: unexpected field")
    return value


def array(value, label):
    require(isinstance(value, list), f"{label}: expected an array")
    return value


def identifier(value, label):
    require(isinstance(value, str) and len(value) <= MAX_IDENTIFIER_LENGTH and bool(value.strip()),
            f"{label}: expected 1–{MAX_IDENTIFIER_LENGTH} characters")
    return value


def choice(value, choices, label):
    require(value in choices, f"{label}: invalid value")
    return value


def number(value, label, *, minimum=0, maximum=1e100, integer=False):
    types = (int,) if integer else (int, float)
    require(type(value) in types and minimum <= value <= maximum, f"{label}: invalid number")
    return value


def optional_number(value, label, **bounds):
    return None if value is None else number(value, label, **bounds)


def positive(value, label, **bounds):
    value = number(value, label, **bounds)
    require(value > 0, f"{label}: expected a positive number")
    return value


def boolean(value, label):
    require(type(value) is bool, f"{label}: expected a boolean")
    return value


def mask(value, width, height):
    rows = array(value, "mask")
    require(len(rows) == height, "mask: wrong height")
    pixels = set()
    for y, row in enumerate(rows):
        require(isinstance(row, str) and len(row) == width and set(row) <= {"0", "1"},
                "mask: expected a full-width binary string")
        pixels.update(y * width + x for x, bit in enumerate(row) if bit == "1")
    return pixels


@dataclass
class Image:
    sample: str
    source: str
    group: str
    split: str
    modality: str
    width: int
    height: int
    unit: str
    pixel_area: float
    parent: str | None
    views: list
    ignored: set
    reference: dict | None
    fully_ignored: set
    excluded: dict
    attributes: dict

    @property
    def scorable(self):
        return self.reference is not None and len(self.ignored) < self.width * self.height

    def mask(self, value):
        return mask(value, self.width, self.height)

    def area(self, pixels):
        return len(pixels) * self.pixel_area

    def diameter(self, pixels):
        return 2 * math.sqrt(self.area(pixels)) / math.sqrt(math.pi)


def image_dimensions(record):
    width = positive(record.get("width"), "width", integer=True)
    height = positive(record.get("height"), "height", integer=True)
    require(width * height <= INPUT_LIMIT, "image: too many pixels")
    return width, height


def read_image(record):
    record = obj(record, "image", "sample_id source_id group_id split modality width height "
                 "pixel_size_nm parent_id view_ids ignore_mask reference excluded_particles")
    width, height = image_dimensions(record)
    pixel_area, unit = 1, "px"
    if record.get("pixel_size_nm") is not None:
        calibration = array(record["pixel_size_nm"], "pixel_size_nm")
        require(len(calibration) == 2, "pixel_size_nm: expected x and y scales")
        pixel_area = math.prod(positive(scale, "pixel_size_nm") for scale in calibration)
        require(pixel_area > 0, "pixel_size_nm: area underflows")
        unit = "nm"

    ignored = set()
    if "ignore_mask" in record:
        ignored = mask(record["ignore_mask"], width, height)
    excluded = {}
    for key, raw in obj(record.get("excluded_particles", {}), "excluded_particles").items():
        raw = obj(raw, "excluded particle", "mask reason")
        pixels = mask(raw.get("mask"), width, height)
        require(bool(pixels), "excluded particle: empty mask")
        excluded[key] = identifier(raw.get("reason"), "exclusion reason")
        ignored.update(pixels)

    require("reference" in record, "image: reference must be an object or null")
    reference, attributes = None, {}
    if record["reference"] is not None:
        reference = {}
        for key, raw in obj(record["reference"], "reference").items():
            require(key not in excluded, "particle: both scored and excluded")
            raw = obj(raw, "reference particle", "mask agglomerated low_contrast")
            pixels = mask(raw.get("mask"), width, height)
            require(bool(pixels), "reference particle: empty mask")
            # Preserve the original GT for prompt scoring and size strata.
            reference[key] = pixels
            attributes[key] = {
                field: None if raw.get(field) is None else boolean(raw[field], field)
                for field in ("agglomerated", "low_contrast")
            }

    parent = record.get("parent_id")
    views = [identifier(view, "view ID") for view in array(record.get("view_ids", []), "view_ids")]
    return Image(
        identifier(record.get("sample_id"), "sample_id"),
        identifier(record.get("source_id"), "source_id"),
        identifier(record.get("group_id"), "group_id"),
        choice(record.get("split"), ("training", "development", "evaluation"), "split"),
        choice(record.get("modality"), MODALITIES, "modality"),
        width, height, unit, pixel_area,
        None if parent is None else identifier(parent, "parent_id"),
        views, ignored, reference,
        {key for key, pixels in (reference or {}).items() if pixels.issubset(ignored)},
        excluded, attributes,
    )


def validate_provenance(images):
    assignments = {}
    for image in images.values():
        keys = [("sample", image.sample), ("source", image.source), ("group", image.group)]
        keys.extend(("view", view) for view in image.views)
        for key in keys:
            assignment = image.group, image.split
            require(assignments.setdefault(key, assignment) == assignment,
                    "provenance: related images must share a group and split")
        if image.parent is not None:
            parent = images.get(image.parent)
            require(parent is not None and (parent.sample, parent.source) ==
                    (image.sample, image.source), "provenance: invalid parent linkage")
    visited = set()
    for key in images:
        chain = set()
        while key is not None and key not in visited:
            require(key not in chain, "provenance: parent cycle")
            chain.add(key)
            key = images[key].parent
        visited.update(chain)


@dataclass
class Protocol:
    match_iou: Fraction
    overlap_pixels: int
    overlap_fraction: Fraction
    final_iou: Fraction
    time_limit_s: float
    size_edges: dict

    def stratum(self, image, key):
        diameter = image.diameter(image.reference[key])
        index = bisect_right(self.size_edges[image.unit], diameter)
        attrs = image.attributes[key]
        return image.modality, image.unit, index, attrs["agglomerated"], attrs["low_contrast"]


def read_protocol(record):
    record = obj(record, "protocol",
                 "match_iou overlap_pixels overlap_fraction final_iou time_limit_s size_edges")
    edges = obj(record.get("size_edges", {}), "size_edges", "px nm")
    edges = {unit: [positive(edge, "size edge") for edge in array(edges.get(unit, []), "size edges")]
             for unit in UNITS}
    require(all(values == sorted(set(values)) for values in edges.values()),
            "size_edges: boundaries must increase")
    return Protocol(
        Fraction(str(positive(record.get("match_iou"), "match_iou", maximum=1))),
        positive(record.get("overlap_pixels"), "overlap_pixels", integer=True),
        Fraction(str(positive(record.get("overlap_fraction"), "overlap_fraction", maximum=1))),
        Fraction(str(positive(record.get("final_iou"), "final_iou", maximum=1))),
        positive(record.get("time_limit_s"), "time_limit_s"),
        edges,
    )


def distribution(values):
    ordered = sorted(values)
    if not ordered:
        return dict(n=0, mean=None, median=None, p95=None)
    lower, remainder = divmod(95 * (len(ordered) - 1), 100)
    upper = min(lower + 1, len(ordered) - 1)
    return dict(n=len(ordered), mean=fmean(ordered), median=median(ordered),
                p95=ordered[lower] + (ordered[upper] - ordered[lower]) * (remainder / 100))


def observed(values, *, require_all=False):
    values = list(values)
    measured = [value for value in values if value is not None and value != "not_applicable"]
    missing = values.count(None)
    result = distribution(measured)
    if require_all and missing:
        result = dict(n=result["n"], mean=None, median=None, p95=None)
    return dict(result, missing=missing, not_applicable=values.count("not_applicable"))


def error_stats(values):
    values = list(values)
    return dict(distribution(values), mean_absolute=fmean(map(abs, values)) if values else None)


def rate(numerator, denominator):
    return dict(numerator=numerator, denominator=denominator,
                rate=numerator / denominator if denominator else None)


def iou(left, right):
    return Fraction(len(left & right), len(left | right))


@dataclass
class Edge:
    target: int
    reverse: int
    cost: tuple
    available: bool


def add_edge(graph, source, target, cost=(0, 0)):
    forward = Edge(target, len(graph[target]), cost, True)
    reverse = Edge(source, len(graph[source]), (-cost[0], -cost[1]), False)
    graph[source].append(forward)
    graph[target].append(reverse)
    return forward


def augment(graph, sink):
    """Send one unit along the cheapest residual path, if one exists."""
    distance = [None] * len(graph)
    previous = [None] * len(graph)
    distance[0] = (0, 0)
    for _ in range(len(graph) - 1):
        changed = False
        for start, edges in enumerate(graph):
            if distance[start] is None:
                continue
            score, order = distance[start]
            for edge in edges:
                if not edge.available:
                    continue
                cost = score + edge.cost[0], order + edge.cost[1]
                if distance[edge.target] is None or cost < distance[edge.target]:
                    distance[edge.target] = cost
                    previous[edge.target] = start, edge
                    changed = True
        if not changed:
            break
    if previous[sink] is None:
        return False
    while sink:
        start, edge = previous[sink]
        edge.available = False
        graph[sink][edge.reverse].available = True
        sink = start
    return True


def match_masks(reference, predictions, threshold):
    """Maximum-cardinality, maximum-IoU matching with an exact ID tie-break."""
    if not reference or not predictions:
        return []
    gt_ids = sorted(reference)
    pred_ids = sorted(predictions)
    offset = 1 + len(gt_ids)
    sink = offset + len(pred_ids)
    graph = [[] for _ in range(sink + 1)]
    pairs = {}
    threshold = Fraction(str(threshold))
    base = len(pred_ids) + 1
    for j in range(len(pred_ids)):
        add_edge(graph, offset + j, sink)
    for i, gt in enumerate(gt_ids, 1):
        add_edge(graph, 0, i)
        weight = base ** (len(gt_ids) - i)
        for j, pred in enumerate(pred_ids):
            if not reference[gt] or not predictions[pred]:
                continue
            score = iou(reference[gt], predictions[pred])
            if score >= threshold:
                # Treat unmatched as the last choice in each sorted GT position.
                order = (j - len(pred_ids)) * weight
                pairs[gt, pred] = add_edge(graph, i, offset + j, (-score, order))
    while augment(graph, sink):
        pass
    return [pair for pair, edge in pairs.items() if not edge.available]


def validate_prompt(mode, prompt, image):
    coordinates = array(prompt, "prompt")
    if mode == "box":
        require(len(coordinates) == 4, "box: expected four coordinates")
        x0, y0, x1, y1 = [number(value, "box coordinate", integer=True) for value in coordinates]
        require(x0 < x1 <= image.width and y0 < y1 <= image.height, "box: outside image or empty")
        return
    require(bool(coordinates), "point: expected at least one point")
    for point in coordinates:
        require(len(array(point, "point")) == 3, "point: expected x, y and label")
        number(point[0], "point x", maximum=image.width - 1, integer=True)
        number(point[1], "point y", maximum=image.height - 1, integer=True)
        number(point[2], "point label", maximum=1, integer=True)


def prompt_result(raw, mode, image, gt, protocol):
    if raw is None:
        return {"outcome": "missing", "initial": "missing" if mode != "manual" else "not_applicable"}
    raw = obj(raw, "prompt result", "initial initial_mask outcome final_mask correction_s total_s "
              + " ".join(OPERATIONS))
    outcome = choice(raw.get("outcome"), ("confirmed", "cancelled", *STOPPED), "prompt outcome")
    correction = optional_number(raw.get("correction_s"), "correction_s")
    total = optional_number(raw.get("total_s"), "total_s")
    require(correction is None or total is None or correction <= total,
            "correction_s: exceeds total_s")
    initial, initial_score = "not_applicable", None
    if mode == "manual":
        require(not ({"initial", "initial_mask", *OPERATIONS} & raw.keys()),
                "manual result: model fields are inapplicable")
    else:
        initial = choice(raw.get("initial"), (*OPERABLE, *STOPPED), "initial status")
        if initial == "candidate":
            candidate = image.mask(raw.get("initial_mask"))
            require(bool(candidate), "initial candidate: use empty status for an empty mask")
            initial_score = float(iou(gt, candidate))
        else:
            require("initial_mask" not in raw, "initial_mask: requires candidate status")
            initial_score = 0.0
        if initial in STOPPED:
            require(correction is None and all(raw.get(field) is None for field in OPERATIONS)
                    and outcome == initial, "prompt result: initial request never became operable")

    final_score = area_error = diameter_error = None
    if outcome == "confirmed":
        final = image.mask(raw.get("final_mask"))
        score = iou(gt, final)
        if final:
            final_score = float(score)
            area_error = image.area(final) - image.area(gt)
            diameter_error = image.diameter(final) - image.diameter(gt)
        outcome = "completed" if score >= protocol.final_iou else "below_threshold"
    else:
        require("final_mask" not in raw, "final_mask: requires a confirmed outcome")
    return {
        "initial": initial, "initial_iou": initial_score, "outcome": outcome,
        "correction_s": correction, "total_s": total,
        "penalized_total_s": total if outcome == "completed" else protocol.time_limit_s,
        "final_iou": final_score, "area_error": area_error, "diameter_error": diameter_error,
        **{field: optional_number(raw.get(field), field, integer=True) for field in OPERATIONS},
    }


def prompt_summary(rows, mode):
    results = [result for _, result in rows]
    outcomes = Counter(result["outcome"] for result in results)
    completed = [result for result in results if result["outcome"] == "completed"]
    confirmed = [(unit, result) for unit, result in rows if result.get("final_iou") is not None]
    completion = rate(len(completed), len(rows))
    if outcomes["missing"]:
        completion["rate"] = None
    summary = {
        "planned": len(rows),
        "outcomes": dict(outcomes),
        "completion": completion,
        "penalized_total_s": observed((r.get("penalized_total_s") for r in results), require_all=True),
        "completed": {
            field: observed(r.get(field) for r in completed)
            for field in ("correction_s", "total_s", *(OPERATIONS if mode != "manual" else ()))
        },
        "confirmation": rate(len(confirmed), len(rows)),
        "final_iou": distribution(result["final_iou"] for _, result in confirmed),
        "final_by_unit": {
            unit: {field: error_stats(result[field] for actual, result in confirmed if unit == actual)
                   for field in ("area_error", "diameter_error")}
            for unit in UNITS
        },
    }
    if mode != "manual":
        summary["initial_status"] = dict(Counter(result["initial"] for result in results))
        summary["initial_iou"] = observed((r.get("initial_iou") for r in results), require_all=True)
    return summary


def stratum_fields(key):
    modality, unit, size_bin, agglomerated, low_contrast = key
    return dict(modality=modality, unit=unit, size_bin=size_bin, agglomerated=agglomerated,
                low_contrast=low_contrast)


def paired_comparison(trials, left, right, manual=False):
    metrics = ("correction_s", "total_s", "penalized_total_s", "final_iou", "completion")
    if not manual:
        metrics = (*metrics, "initial_iou", *OPERATIONS)
    pairs = [(trial["results"][left], trial["results"][right]) for trial in trials
             if left in trial["results"] and right in trial["results"]]

    def value(result, metric):
        if metric == "completion":
            return None if result["outcome"] == "missing" else int(result["outcome"] == "completed")
        return result.get(metric)

    deltas = {}
    for metric in metrics:
        values = [(value(first, metric), value(second, metric)) for first, second in pairs]
        deltas[f"{metric}_delta"] = observed(
            a - b if a is not None and b is not None else None for a, b in values
        )
    return dict(left=left, right=right, planned=len(pairs), **deltas)


def compare_by_modality(trials, left, right, *, manual=False):
    grouped = defaultdict(list)
    for trial in trials:
        grouped[trial["stratum"]["modality"]].append(trial)
    return dict(
        paired_comparison(trials, left, right, manual=manual),
        by_modality={
            modality: paired_comparison(selected, left, right, manual=manual)
            for modality, selected in grouped.items()
        },
    )


def evaluate_prompts(records, configurations, images, protocol):
    trials = {}
    summaries, strata = defaultdict(list), defaultdict(lambda: defaultdict(list))
    paired_trials, manual_trials = defaultdict(list), defaultdict(list)
    for name, raw in obj(records, "prompt_trials").items():
        raw = obj(raw, "trial", "image_id particle_id mode prompt manual results")
        image_id = identifier(raw.get("image_id"), "trial image_id")
        require(image_id in images, "trial: expected an evaluation image")
        image = images[image_id]
        key = identifier(raw.get("particle_id"), "trial particle_id")
        require(image.scorable and key in image.reference and key not in image.fully_ignored,
                "trial: expected a scored reference particle")
        mode = choice(raw.get("mode"), PROMPT_MODES, "trial mode")
        validate_prompt(mode, raw.get("prompt"), image)
        manual = boolean(raw.get("manual", False), "manual")
        planned = {
            config: mode if mode in modes else "manual"
            for config, modes in configurations.items()
            if mode in modes or (manual and "manual" in modes)
        }
        require(mode in planned.values(), "trial: no configuration supports the prompt")
        require(not manual or "manual" in planned.values(), "trial: manual configuration required")
        results = obj(raw.get("results", {}), "trial results")
        require(results.keys() <= planned.keys(), "trial result: unplanned configuration")
        stratum = protocol.stratum(image, key)
        scored = {}
        for config, actual_mode in planned.items():
            result = prompt_result(results.get(config), actual_mode, image, image.reference[key], protocol)
            scored[config] = result
            row = image.unit, result
            summaries[config, actual_mode].append(row)
            strata[config, actual_mode][stratum].append(row)
        trial = dict(image_id=image_id, particle_id=key, mode=mode, prompt=raw["prompt"],
                     stratum=stratum_fields(stratum), results=scored)
        trials[name] = trial
        paired_trials[mode].append(trial)
        if manual:
            manual_trials[mode].append(trial)

    comparisons = {}
    manuals = sorted(config for config, modes in configurations.items() if "manual" in modes)
    for mode in PROMPT_MODES:
        models = sorted(config for config, modes in configurations.items() if mode in modes)
        comparisons[mode] = [
            compare_by_modality(paired_trials[mode], a, b) for a, b in combinations(models, 2)
        ] if paired_trials[mode] else []
        comparisons[f"{mode}_vs_manual"] = [
            compare_by_modality(manual_trials[mode], a, b, manual=True)
            for a in models for b in manuals
        ] if manual_trials[mode] else []
    return {
        "trials": trials, "comparisons": comparisons,
        "summary": {
            config: {
                mode: dict(
                    prompt_summary(summaries[config, mode], mode),
                    by_modality={
                        modality: prompt_summary(
                            [row for key, rows in strata[config, mode].items()
                             if key[0] == modality for row in rows], mode,
                        )
                        for modality in MODALITIES
                    },
                    strata=[dict(stratum_fields(key), **prompt_summary(rows, mode))
                            for key, rows in sorted(strata[config, mode].items(), key=lambda item: str(item[0]))],
                )
                for mode in modes if mode in INTERACTION_MODES
            }
            for config, modes in configurations.items()
        },
    }


def automatic_image(image, raw, protocol):
    status = "missing"
    predictions = {}
    if raw is not None:
        raw = obj(raw, "automatic observation", "status predictions")
        status = choice(raw.get("status"), ("ok", *STOPPED), "automatic status")
        if status == "ok":
            predictions = {key: image.mask(value) for key, value in
                           obj(raw.get("predictions"), "predictions").items()}
        else:
            require("predictions" not in raw, "predictions: requires ok status")
    if image.reference is None:
        return dict(status="unknown_reference", observation_status=status)
    if not image.scorable:
        return dict(status="unscorable", observation_status=status, reason="no_valid_pixels")
    gt = {key: pixels - image.ignored for key, pixels in image.reference.items()}
    gt = {key: pixels for key, pixels in gt.items() if pixels}
    if status != "ok":
        return dict(status=status, gt=len(gt))

    valid = {key: pixels - image.ignored for key, pixels in predictions.items()}
    valid = {key: pixels for key, pixels in valid.items() if pixels}
    empty = sum(not pixels for pixels in predictions.values())
    matched = match_masks(gt, valid, protocol.match_iou)
    gt_degree, pred_degree = Counter(), Counter()
    for gt_id, left in gt.items():
        for pred_id, right in valid.items():
            common = len(left & right)
            if (common >= protocol.overlap_pixels and
                    Fraction(common, min(len(left), len(right))) >= protocol.overlap_fraction):
                gt_degree[gt_id] += 1
                pred_degree[pred_id] += 1
    pairs = {a: b for a, b in matched}
    particles = {}
    for key, pixels in gt.items():
        pred = pairs.get(key)
        particles[key] = {
            "prediction_id": pred,
            "iou": float(iou(pixels, valid[pred])) if pred is not None else None,
            "diameter_error": (image.diameter(valid[pred]) - image.diameter(pixels)
                               if pred is not None else None),
            "split": gt_degree[key] > 1,
        }
    return dict(
        status="ok", gt=len(gt), predictions=len(valid), particles=particles,
        missed=sorted(gt.keys() - pairs.keys()),
        extra=sorted(valid.keys() - set(pairs.values())),
        merged=sorted(key for key, degree in pred_degree.items() if degree > 1),
        split=sorted(key for key, degree in gt_degree.items() if degree > 1),
        count_error=len(valid) - len(gt), empty_predictions=empty,
        excluded_predictions=len(predictions) - len(valid) - empty,
        excluded_gt=len(image.reference) - len(gt),
    )


def diameter_stats(particles):
    errors = [row["diameter_error"] for row in particles if row["diameter_error"] is not None]
    return dict(error_stats(errors), coverage=rate(len(errors), len(particles)))


def automatic_summary(rows):
    statuses = Counter(row["status"] for _, row in rows)
    successful = [(image, row) for image, row in rows if row["status"] == "ok"]
    scored = [row for _, row in successful]
    gt = sum(row["gt"] for row in scored)
    predictions = sum(row["predictions"] for row in scored)
    observed_statuses = Counter(row.get("observation_status", row["status"]) for _, row in rows)
    failure = rate(sum(observed_statuses[status] for status in STOPPED), len(rows))
    if observed_statuses["missing"]:
        failure["rate"] = None
    return {
        "planned": len(rows),
        "status": dict(statuses),
        "observation_status": dict(observed_statuses),
        "failure": failure,
        "failed_gt": sum(row.get("gt", 0) for _, row in rows if row["status"] in STOPPED),
        "missing_observations": observed_statuses["missing"],
        "miss": rate(sum(len(row["missed"]) for row in scored), gt),
        "extra": rate(sum(len(row["extra"]) for row in scored), predictions),
        "merge": rate(sum(len(row["merged"]) for row in scored), predictions),
        "split": rate(sum(len(row["split"]) for row in scored), gt),
        "count_error": error_stats(row["count_error"] for row in scored),
        "diameter_by_unit": {
            unit: diameter_stats([particle for image, row in successful if image.unit == unit
                                  for particle in row["particles"].values()])
            for unit in UNITS
        },
        **{field: sum(row[field] for row in scored)
           for field in ("empty_predictions", "excluded_predictions", "excluded_gt")},
    }


def automatic_strata(rows, protocol):
    strata = defaultdict(list)
    for image, row in rows:
        for key, particle in row.get("particles", {}).items():
            strata[protocol.stratum(image, key)].append((image, particle))
    result = []
    for key, members in sorted(strata.items(), key=lambda item: str(item[0])):
        particles = [particle for _, particle in members]
        result.append(dict(
            stratum_fields(key), **provenance_counts(image for image, _ in members),
            miss=rate(sum(particle["prediction_id"] is None for particle in particles), len(particles)),
            split=rate(sum(particle["split"] for particle in particles), len(particles)),
            diameter_error=diameter_stats(particles),
        ))
    return result


def evaluate_automatic(records, configurations, images, protocol):
    records = obj(records, "automatic")
    applicable = {config for config, modes in configurations.items() if "automatic" in modes}
    require(records.keys() <= applicable, "automatic: unplanned configuration")
    report = {}
    for config in configurations:
        if config not in applicable:
            report[config] = {"status": "not_applicable"}
            continue
        observations = obj(records.get(config, {}), "automatic observations")
        require(observations.keys() <= images.keys(), "automatic: expected an evaluation image")
        scored = {key: automatic_image(image, observations.get(key), protocol)
                  for key, image in images.items()}
        rows = [(images[key], row) for key, row in scored.items()]
        summary = automatic_summary(rows)
        report[config] = {
            "status": summary["status"], "summary": summary, "images": scored,
            "by_modality": {
                modality: automatic_summary([(image, row) for image, row in rows if image.modality == modality])
                for modality in MODALITIES
            },
            "strata": automatic_strata(rows, protocol),
        }
    return report


def performance_summary(rows):
    successful = [row for _, row in rows if row["status"] == "ok"]
    missing = sum(row["status"] == "missing" for _, row in rows)
    return dict(
        planned=len(rows), status=dict(Counter(row["status"] for _, row in rows)),
        **{metric: observed([row[metric] for row in successful] + [None] * missing)
           for metric in ("latency_s", "peak_vram_bytes")},
    )


def evaluate_performance(records, configurations, images):
    phases = ("cold", "warm")
    observations = defaultdict(list)
    for raw in array(records, "performance"):
        raw = obj(raw, "performance observation",
                  "configuration image_id mode phase status latency_s peak_vram_bytes")
        config = identifier(raw.get("configuration"), "performance configuration")
        mode = choice(raw.get("mode"), (*PROMPT_MODES, "automatic"), "performance mode")
        require(mode in configurations.get(config, ()), "performance: unplanned configuration/mode")
        image_id = identifier(raw.get("image_id"), "performance image_id")
        require(image_id in images, "performance: expected an evaluation image")
        phase = choice(raw.get("phase"), phases, "phase")
        status = choice(raw.get("status"), ("ok", "missing", *STOPPED), "performance status")
        latency = optional_number(raw.get("latency_s"), "latency_s")
        memory = raw.get("peak_vram_bytes")
        if memory != "not_applicable":
            memory = optional_number(memory, "peak_vram_bytes", integer=True)
        require(status != "missing" or (latency is None and memory is None),
                "performance: missing run cannot carry measurements")
        observations[config, mode, phase].append(
            (images[image_id], dict(status=status, latency_s=latency, peak_vram_bytes=memory))
        )
    return {
        config: {
            mode: {
                phase: dict(
                    performance_summary(observations[config, mode, phase]),
                    by_modality={
                        modality: performance_summary([
                            (image, row) for image, row in observations[config, mode, phase]
                            if image.modality == modality
                        ])
                        for modality in MODALITIES
                    },
                )
                for phase in phases
            }
            for mode in modes if mode != "manual"
        }
        for config, modes in configurations.items()
    }


def provenance_counts(images):
    images = list(images)
    return dict(samples=len({image.sample for image in images}),
                sources=len({image.source for image in images}),
                groups=len({image.group for image in images}))


def coverage(images, protocol):
    strata = defaultdict(list)
    for image in images.values():
        for key in image.reference or {}:
            strata[protocol.stratum(image, key)].append((image, key))
    result = {}
    for modality in MODALITIES:
        selected = [image for image in images.values() if image.modality == modality]
        result[modality] = {
            **provenance_counts(selected),
            "images": len(selected),
            "reference_particles": sum(len(image.reference or {}) for image in selected),
            "unknown_reference_images": sum(image.reference is None for image in selected),
            "unscorable_images": sum(image.reference is not None and not image.scorable
                                     for image in selected),
            "excluded_particles": sum(len(image.excluded) for image in selected),
            "exclusion_reasons": dict(Counter(reason for image in selected
                                              for reason in image.excluded.values())),
        }
    result["strata"] = [
        dict(stratum_fields(key), **provenance_counts(image for image, _ in members),
             reference_particles=len(members),
             fully_ignored_particles=sum(gt in image.fully_ignored for image, gt in members))
        for key, members in sorted(strata.items(), key=lambda item: str(item[0]))
    ]
    return result


def check_report_budget(document, configurations, images):
    """Bound report expansion and matching before decoding masks or scoring."""
    mode_counts = Counter(mode for modes in configurations.values() for mode in modes)
    auto = mode_counts["automatic"]
    # Fixed summaries, including modality and performance-phase breakdowns.
    rows = 16 + len(configurations) + 3 * sum(mode_counts.values()) + 6 * sum(
        mode_counts[mode] for mode in (*PROMPT_MODES, "automatic")
    )
    rows += len(images) + len(array(document.get("performance", []), "performance"))
    rows += len(obj(document.get("excluded_images", {}), "excluded_images"))
    dimensions, reference_counts = {}, {}
    mask_pixels = matching_work = 0
    for key, raw in images.items():
        raw = obj(raw, "image")
        width, height = image_dimensions(raw)
        pixels = width * height
        reference = raw.get("reference")
        gt = 0 if reference is None else len(obj(reference, "reference"))
        excluded = len(obj(raw.get("excluded_particles", {}), "excluded_particles"))
        mask_pixels += pixels * (gt + excluded + ("ignore_mask" in raw))
        if raw.get("split") == "evaluation":
            dimensions[key] = pixels
            reference_counts[key] = gt
            rows += auto + gt + excluded  # Image rows, coverage strata and exclusion reasons.
            matching_work += auto * gt * pixels  # Clipping GT per configuration.

    trials, manual_trials = Counter(), Counter()
    for raw in obj(document.get("prompt_trials", {}), "prompt_trials").values():
        raw = obj(raw, "trial")
        mode = choice(raw.get("mode"), PROMPT_MODES, "trial mode")
        key = identifier(raw.get("image_id"), "trial image_id")
        require(key in dimensions, "trial: expected an evaluation image")
        manual = boolean(raw.get("manual", False), "manual")
        trials[mode] += 1
        manual_trials[mode] += manual
        planned = mode_counts[mode] + manual * mode_counts["manual"]
        rows += 1 + 2 * planned  # Trial, configured results, worst-case prompt strata.
        for result in obj(raw.get("results", {}), "trial results").values():
            if result is not None:
                obj(result, "prompt result")
                mask_pixels += dimensions[key] * (("initial_mask" in result) + ("final_mask" in result))

    comparisons = paired_trials = 0
    for mode in PROMPT_MODES:
        models = mode_counts[mode]
        model_pairs = models * (models - 1) // 2
        manual_pairs = models * mode_counts["manual"]
        comparisons += model_pairs * bool(trials[mode]) + manual_pairs * bool(manual_trials[mode])
        paired_trials += model_pairs * trials[mode] + manual_pairs * manual_trials[mode]
    require(comparisons <= MAX_COMPARISONS and paired_trials <= MAX_PAIRED_TRIALS,
            f"comparison budget: at most {MAX_COMPARISONS} pairs and "
            f"{MAX_PAIRED_TRIALS} paired trials")
    rows += 3 * comparisons

    for config, records in obj(document.get("automatic", {}), "automatic").items():
        require("automatic" in configurations.get(config, ()), "automatic: unplanned configuration")
        for key, raw in obj(records, "automatic observations").items():
            require(key in dimensions, "automatic: expected an evaluation image")
            if raw is None or obj(raw, "automatic observation").get("status") != "ok":
                continue
            predictions = len(obj(raw.get("predictions"), "predictions"))
            gt, pixels = reference_counts[key], dimensions[key]
            rows += 2 * (gt + predictions)  # GT results and strata, extra and merged IDs.
            mask_pixels += predictions * pixels
            if gt and predictions:
                pairs = gt * predictions
                graph_size = gt + predictions
                matching_work += (
                    2 * pairs * pixels
                    + 2 * (pairs + graph_size) * (graph_size + 1) * (min(gt, predictions) + 1)
                )
    require(rows <= MAX_REPORT_ROWS, f"report budget: at most {MAX_REPORT_ROWS} estimated rows")
    require(mask_pixels <= MAX_MASK_PIXELS, f"mask budget: at most {MAX_MASK_PIXELS} input pixels")
    require(matching_work <= MAX_MATCH_WORK, f"matching budget: at most {MAX_MATCH_WORK} work units")


def evaluate(document):
    """Validate a schema-v1 observation document and return JSON-compatible results."""
    document = obj(document, "document", "schema_version evidence protocol configurations images "
                   "excluded_images prompt_trials automatic performance metadata")
    number(document.get("schema_version"), "schema_version", minimum=1, maximum=1, integer=True)
    choice(document.get("evidence"), ("synthetic",), "evidence")
    metadata = obj(document.get("metadata", {}), "metadata")
    protocol = read_protocol(document.get("protocol"))
    raw_configurations = obj(document.get("configurations"), "configurations")
    require(0 < len(raw_configurations) <= MAX_CONFIGURATIONS,
            f"configurations: expected 1–{MAX_CONFIGURATIONS} configurations")
    configurations = {}
    for config, modes in raw_configurations.items():
        configured = [choice(mode, MODES, "configuration mode") for mode in array(modes, "modes")]
        require(configured and len(set(configured)) == len(configured),
                "configuration: modes must be nonempty and unique")
        require("manual" not in configured or configured == ["manual"],
                "configuration: manual is a standalone mode")
        configurations[config] = configured
    raw_images = obj(document.get("images"), "images")
    check_report_budget(document, configurations, raw_images)
    images = {key: read_image(raw) for key, raw in raw_images.items()}
    validate_provenance(images)
    excluded = obj(document.get("excluded_images", {}), "excluded_images")
    require(not (excluded.keys() & images.keys()), "image: both registered and excluded")
    for reason in excluded.values():
        identifier(reason, "image exclusion reason")
    evaluation = {key: image for key, image in images.items() if image.split == "evaluation"}
    splits = {}
    for split in ("training", "development", "evaluation"):
        selected = [image for image in images.values() if image.split == split]
        splits[split] = dict(images=len(selected), **provenance_counts(selected))
    return {
        "schema_version": 1, "evidence": "synthetic", "decision": "deferred",
        "metadata": metadata, "protocol": document["protocol"],
        "splits": splits,
        "excluded_images": dict(Counter(excluded.values())),
        "coverage": coverage(evaluation, protocol),
        "prompt": evaluate_prompts(document.get("prompt_trials", {}), configurations, evaluation, protocol),
        "automatic": evaluate_automatic(document.get("automatic", {}), configurations, evaluation, protocol),
        "performance": evaluate_performance(document.get("performance", []), configurations, evaluation),
    }


def unique_keys(items):
    result = {}
    for key, value in items:
        require(key not in result, "JSON: duplicate object key")
        result[key] = value
    return result


def invalid_constant(_value):
    raise ValueError("JSON: non-finite number")


def finite_float(value):
    parsed = float(value)
    require(math.isfinite(parsed), "JSON: non-finite number")
    return parsed


def main(argv=None):
    parser = argparse.ArgumentParser(description="Evaluate precomputed synthetic particle observations.")
    parser.add_argument("input", help="UTF-8 JSON file, or - for stdin")
    args = parser.parse_args(argv)
    try:
        if args.input == "-":
            raw = sys.stdin.buffer.read(INPUT_LIMIT + 1)
        else:
            with Path(args.input).open("rb") as stream:
                raw = stream.read(INPUT_LIMIT + 1)
        require(len(raw) <= INPUT_LIMIT, "input exceeds 16 MiB")
        document = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_keys,
                              parse_constant=invalid_constant, parse_float=finite_float)
        output = json.dumps(evaluate(document), ensure_ascii=True, allow_nan=False, sort_keys=True)
    except OSError:
        print("error: could not read input", file=sys.stderr)
        return 2
    except (ValueError, OverflowError, RecursionError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    print(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
