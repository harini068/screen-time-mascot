"""Flask backend for the friendly screen-time reminder."""

import json
import os
import tempfile
import threading
import uuid
from datetime import date

from flask import Flask, jsonify, render_template, request, send_from_directory, session

app = Flask(__name__)


def _is_cloud_environment():
    return any(
        os.environ.get(name)
        for name in ("RENDER", "RAILWAY_ENVIRONMENT", "FLY_APP_NAME", "DYNO", "K_SERVICE")
    )


def _is_production():
    return (
        _is_cloud_environment()
        or os.environ.get("APP_ENV", "").lower() == "production"
        or os.environ.get("FLASK_ENV", "").lower() == "production"
    )


secret_key = os.environ.get("SECRET_KEY")
if not secret_key and _is_production():
    raise RuntimeError("Set the SECRET_KEY environment variable before starting in production.")

app.config["SECRET_KEY"] = secret_key or "development-only-change-me"


def _default_stats_path():
    configured_path = os.environ.get("SCREEN_TIME_STATS_FILE") or os.environ.get("STATS_FILE")
    if configured_path:
        if os.path.isabs(configured_path):
            return configured_path
        return os.path.join(app.root_path, configured_path)
    if _is_production():
        return os.path.join(tempfile.gettempdir(), "stats.json")
    return os.path.join(app.root_path, "stats.json")


app.config["STATS_FILE"] = _default_stats_path()

EYE_BREAK_SECONDS = 20 * 60
POSTURE_BREAK_SECONDS = 45 * 60
HYDRATION_BREAK_SECONDS = 60 * 60
WARNING_THRESHOLDS = (EYE_BREAK_SECONDS, POSTURE_BREAK_SECONDS, HYDRATION_BREAK_SECONDS)

_stats_lock = threading.RLock()

WARNINGS = {
    "eyes": {
        "threshold": EYE_BREAK_SECONDS,
        "title": "Give your eyes a little holiday!",
        "message": "Look at something about 20 feet away for 20 seconds. Your eyes will thank you!",
        "kind": "eyes",
    },
    "stretch": {
        "threshold": POSTURE_BREAK_SECONDS,
        "title": "Time to stretch!",
        "message": "Roll your shoulders, stand up, and stretch your back for a moment.",
        "kind": "stretch",
    },
    "water": {
        "threshold": HYDRATION_BREAK_SECONDS,
        "title": "A sip and a pause?",
        "message": "Take a short screen break and have some water if you need it.",
        "kind": "water",
    },
}
WARNING_ORDER = tuple(WARNINGS)
PREVIEW_NAMES = {"eye": "eyes", "stretch": "stretch", "hydration": "water"}


def _new_daily_stats():
    return {
        "date": date.today().isoformat(),
        "screen_seconds": 0,
        "breaks_taken": 0,
        "trackers": {},
    }


def _load_daily_stats():
    """Load today's totals, starting a clean record when the date changes."""
    path = app.config["STATS_FILE"]
    if not os.path.exists(path):
        return _new_daily_stats()

    with open(path, "r", encoding="utf-8") as stats_file:
        stats = json.load(stats_file)
    if not isinstance(stats, dict) or not isinstance(stats.get("date"), str):
        raise ValueError("stats.json must contain a daily stats object with a date")
    if stats["date"] != date.today().isoformat():
        return _new_daily_stats()
    if (
        not isinstance(stats.get("screen_seconds"), int)
        or not isinstance(stats.get("breaks_taken"), int)
        or not isinstance(stats.get("trackers"), dict)
    ):
        raise ValueError("stats.json has an invalid daily stats format")
    return stats


def _save_daily_stats(stats):
    """Atomically persist stats so a partial write cannot corrupt the daily file."""
    path = os.path.abspath(app.config["STATS_FILE"])
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary_path = path + ".tmp"
    with open(temporary_path, "w", encoding="utf-8") as stats_file:
        json.dump(stats, stats_file, indent=2)
    os.replace(temporary_path, path)


def _get_tracker(stats):
    tracker_id = session.get("tracker_id")
    if not tracker_id:
        tracker_id = uuid.uuid4().hex
        session["tracker_id"] = tracker_id

    return stats["trackers"].setdefault(
        tracker_id,
        {
            "active_seconds": 0,
            "next_warning": 0,
            "snoozed_kind": None,
            "snoozed_until": None,
        },
    )


def _reminders(tracker):
    reminders = []
    for index, kind in enumerate(WARNING_ORDER):
        warning = WARNINGS[kind]
        if index < tracker["next_warning"]:
            state = "done"
            remaining_seconds = 0
        elif tracker["snoozed_kind"] == kind:
            state = "snoozed"
            remaining_seconds = max(0, tracker["snoozed_until"] - tracker["active_seconds"])
        else:
            state = "upcoming"
            remaining_seconds = max(0, warning["threshold"] - tracker["active_seconds"])
        reminders.append(
            {
                "kind": kind,
                "title": warning["title"],
                "at_minutes": warning["threshold"] // 60,
                "state": state,
                "remaining_seconds": remaining_seconds,
            }
        )
    return reminders


def _status(stats, tracker, warning=None):
    next_threshold = None
    if tracker["next_warning"] < len(WARNING_THRESHOLDS):
        next_threshold = WARNING_THRESHOLDS[tracker["next_warning"]]
    return {
        "active_seconds": tracker["active_seconds"],
        "next_threshold": next_threshold,
        "warning": warning,
        "today_total_seconds": stats["screen_seconds"],
        "breaks_taken": stats["breaks_taken"],
        "reminders": _reminders(tracker),
    }


def _take_due_warning(tracker):
    if tracker["snoozed_kind"]:
        if tracker["active_seconds"] < tracker["snoozed_until"]:
            return None
        tracker["snoozed_kind"] = None
        tracker["snoozed_until"] = None

    warning_index = tracker["next_warning"]
    if warning_index >= len(WARNING_ORDER):
        return None
    kind = WARNING_ORDER[warning_index]
    if tracker["active_seconds"] < WARNINGS[kind]["threshold"]:
        return None
    tracker["next_warning"] += 1
    return {
        "title": WARNINGS[kind]["title"],
        "message": WARNINGS[kind]["message"],
        "kind": kind,
    }


def _add_active_time(stats, tracker, seconds):
    tracker["active_seconds"] += seconds
    stats["screen_seconds"] += seconds
    return _take_due_warning(tracker)


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/sw.js")
def service_worker():
    return send_from_directory(
        app.static_folder,
        "sw.js",
        mimetype="application/javascript",
    )


@app.get("/.well-known/assetlinks.json")
def asset_links():
    package_name = os.environ.get("ANDROID_PACKAGE_NAME")
    fingerprints = os.environ.get("ANDROID_SHA256_CERT_FINGERPRINTS", "")
    certificate_fingerprints = [
        fingerprint.strip()
        for fingerprint in fingerprints.split(",")
        if fingerprint.strip()
    ]
    if not package_name or not certificate_fingerprints:
        return jsonify([])

    return jsonify(
        [
            {
                "relation": ["delegate_permission/common.handle_all_urls"],
                "target": {
                    "namespace": "android_app",
                    "package_name": package_name,
                    "sha256_cert_fingerprints": certificate_fingerprints,
                },
            }
        ]
    )


@app.get("/api/status")
def status():
    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        _save_daily_stats(stats)
        return jsonify(_status(stats, tracker))


@app.post("/api/tick")
def tick():
    """Add a small client-measured interval and return any newly due reminder."""
    payload = request.get_json(silent=True) or {}
    seconds = payload.get("seconds")
    if isinstance(seconds, bool) or not isinstance(seconds, int) or not 0 <= seconds <= 30:
        return jsonify({"error": "seconds must be a whole number between 0 and 30"}), 400

    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        warning = _add_active_time(stats, tracker, seconds)
        _save_daily_stats(stats)
        return jsonify(_status(stats, tracker, warning))


@app.post("/api/fast-forward")
def fast_forward():
    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        warning = _add_active_time(stats, tracker, 5 * 60)
        _save_daily_stats(stats)
        result = _status(stats, tracker, warning)
        result["message"] = "Added five minutes to your active screen time."
        return jsonify(result)


@app.post("/api/reset")
def reset():
    """Record a completed break and reset this browser's reminder cycle."""
    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        tracker["active_seconds"] = 0
        tracker["next_warning"] = 0
        tracker["snoozed_kind"] = None
        tracker["snoozed_until"] = None
        stats["breaks_taken"] += 1
        _save_daily_stats(stats)
        result = _status(stats, tracker)
        result["message"] = "Break recorded. Your reminder timer has been reset."
        return jsonify(result)


@app.post("/api/snooze")
def snooze():
    payload = request.get_json(silent=True) or {}
    kind = payload.get("kind")
    if kind not in WARNING_ORDER:
        return jsonify({"error": "kind must be eyes, stretch, or water"}), 400

    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        warning_index = WARNING_ORDER.index(kind)
        tracker["next_warning"] = min(tracker["next_warning"], warning_index)
        tracker["snoozed_kind"] = kind
        tracker["snoozed_until"] = tracker["active_seconds"] + 5 * 60
        _save_daily_stats(stats)
        result = _status(stats, tracker)
        result["message"] = "Reminder snoozed for five active minutes."
        return jsonify(result)


@app.post("/api/preview/<kind>")
def preview(kind):
    warning_kind = PREVIEW_NAMES.get(kind)
    if warning_kind is None:
        return jsonify({"error": "Unknown reminder preview"}), 404
    with _stats_lock:
        stats = _load_daily_stats()
        tracker = _get_tracker(stats)
        warning = dict(WARNINGS[warning_kind])
        warning.pop("threshold")
        warning["kind"] = warning_kind
        return jsonify(_status(stats, tracker, warning))


@app.post("/api/test-warning")
def test_warning():
    return preview("eye")


if __name__ == "__main__":
    debug_enabled = os.environ.get("FLASK_DEBUG", "").lower() in {"1", "true", "yes"}
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", 5000)),
        debug=debug_enabled and not _is_production(),
    )
