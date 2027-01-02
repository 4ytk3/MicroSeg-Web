"""Browser workspace operations on authenticated lab services."""

from base64 import b64decode, b64encode
from io import BytesIO
import math
import re
from uuid import UUID

from PIL import Image
from starlette.exceptions import HTTPException

from api.preview import MAX_BYTES
from .jobs import MAX_IMAGE_BYTES, JobError, JobRevisionConflict, JobService, QueueFull
from .projects import MAX_EDIT_BYTES, ProjectError, ProjectService, RevisionConflict


_SMALL = 16 * 1024
_IMAGE = 4 * ((MAX_BYTES + 2) // 3)
ACTIONS = {
    "projects": ((), _SMALL),
    "create": (("name", "original"), _IMAGE + _SMALL),
    "read": (("id",), _SMALL),
    "save": (("id", "revision", "calibration", "edits"), MAX_EDIT_BYTES + _SMALL),
    "share": (("id", "email"), _SMALL),
    "revoke": (("id", "email"), _SMALL),
    "submit": (("id", "revision", "key", "prompt"), _SMALL),
    "history": ((), _SMALL),
    "cancel": (("id",), _SMALL),
    "result": (("id",), _SMALL),
    "proposal": (("id", "project", "revision", "check"), _SMALL),
}


def _original(value):
    if not isinstance(value, str) or not value:
        raise HTTPException(400)
    if len(value) > _IMAGE:
        raise HTTPException(413)
    try:
        image = b64decode(value, validate=True)
    except ValueError:
        raise HTTPException(400) from None
    if len(image) > MAX_BYTES:
        raise HTTPException(413)
    # validate=True still accepts non-zero pad bits and some extra padding.
    tail = image[-(len(image) % 3 or 3):]
    if len(value) % 4 or b64encode(tail).decode("ascii") != value[-4:]:
        raise HTTPException(400)
    return image


def _summary(project):
    return {"id": project.id, "name": project.name, "revision": project.revision,
            "is_owner": project.is_owner}


def _uuid(value):
    try:
        if isinstance(value, str) and len(value) == 36 and str(parsed := UUID(value)) == value:
            return parsed
    except ValueError:
        pass
    raise HTTPException(400)


def _job(job):
    return {**({"source": job.source} if job.source else {}),
            "id": str(job.id), "status": job.status, "progress": job.progress,
            "created_at": job.created_at.isoformat(), "updated_at": job.updated_at.isoformat()}


def _check_prompt(prompt, original):
    if (not isinstance(prompt, dict) or prompt.keys() != {"model", "points", "box"}
            or prompt["model"] != "sam" or prompt["box"] is not None):
        raise HTTPException(400)
    points = prompt["points"]
    if (not isinstance(points, list) or len(points) != 1 or not isinstance(points[0], list)
            or len(points[0]) != 3 or any(type(n) is not int for n in points[0])):
        raise HTTPException(400)
    x, y, label = points[0]
    with Image.open(BytesIO(original), formats=["PNG", "JPEG", "TIFF"]) as image:
        if label != 1 or not (0 <= x < image.width and 0 <= y < image.height):
            raise HTTPException(400)


def _check_text(value, depth=0):
    # JSON escapes can introduce NUL or lone surrogates after UTF-8 decoding.
    if depth > 32:
        raise HTTPException(400)
    if isinstance(value, dict):
        for key, item in value.items():
            _check_text(key, depth + 1)
            _check_text(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _check_text(item, depth + 1)
    elif isinstance(value, str) and re.search(r"[\x00\ud800-\udfff]", value):
        raise HTTPException(400)


def _check_save(calibration, edits):
    if calibration is not None and (
        type(calibration) not in (int, float) or not 0 < calibration < math.inf
    ):
        raise HTTPException(400)
    if not isinstance(edits, dict) or type(edits.get("version")) is not int or edits["version"] < 1:
        raise HTTPException(400)
    _check_text(edits)


def execute(action: str, session: str, data: dict, projects: ProjectService, jobs: JobService):
    try:
        for field in ("name", "email", "key"):
            if field in data and not isinstance(data[field], str):
                raise HTTPException(400)
        if action == "projects":
            return [_summary(p) for p in projects.list_projects(session)]
        if action == "create":
            return _summary(projects.create(session, data["name"], _original(data["original"]),
                                            None, {"version": 2}))

        if action == "history":
            return [_job(job) for job in jobs.history(session)]
        if action == "cancel":
            return _job(jobs.cancel(session, _uuid(data["id"])))
        if action == "result":
            return jobs.result(session, _uuid(data["id"]))

        if action == "proposal":
            _uuid(data["project"])
            if type(data["check"]) is not bool or type(data["revision"]) is not int or data["revision"] < 1:
                raise HTTPException(400)
            return jobs.proposal(session, _uuid(data["id"]), data["project"], data["revision"],
                                 check=data["check"])

        project_id = data["id"]
        _uuid(project_id)
        if action in ("share", "revoke"):
            change = projects.share if action == "share" else projects.revoke
            return change(session, project_id, data["email"])
        if action == "read":
            project = projects.read(session, project_id)
            return {**_summary(project), "original": b64encode(project.original).decode("ascii"),
                    "sha256": project.sha256, "calibration": project.calibration, "edits": project.edits}

        revision = data["revision"]
        if type(revision) is not int or revision < 1:
            raise HTTPException(400)
        if action == "save":
            _check_save(data["calibration"], data["edits"])
            updated = projects.update_edits(session, project_id, revision,
                                            data["calibration"], data["edits"])
            return {"revision": updated}
        if action == "submit":
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", data["key"]):
                raise HTTPException(400)
            project = projects.read(session, project_id)
            if not project.is_owner:
                raise ProjectError()
            if project.revision != revision:
                raise RevisionConflict()
            if len(project.original) > MAX_IMAGE_BYTES:
                raise HTTPException(413)
            _check_prompt(data["prompt"], project.original)
            return _job(jobs.submit(session, data["key"], project.original, data["prompt"],
                                    project=(project.id, revision)))
    except (RevisionConflict, JobRevisionConflict):
        raise HTTPException(409) from None
    except QueueFull:
        raise HTTPException(429) from None
    except (ProjectError, JobError):
        raise HTTPException(403) from None
