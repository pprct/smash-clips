"""Keep the uploader up to date: pull the latest code from GitHub before it runs.

The upload window does this each time it opens, and upload.py does it when run from the
command line (the window's own runs of upload.py skip it: the window already updated).
If anything new came down, the program starts itself again so the new code is what runs.

It never stops the uploader from working: when there's no git, no internet, the folder isn't
on the main branch, or it has changes of its own that a pull would clash with, it says why and
carries on with the code it has. Set SMASH_CLIPS_NO_UPDATE=1 (or pass --no-update to upload.py)
to skip it.
"""
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
SKIP = "SMASH_CLIPS_NO_UPDATE"
UPDATED = "SMASH_CLIPS_UPDATED"  # set for the restarted program: what the update said
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)  # no console flashing up on Windows


def _git(*args, timeout=20):
    return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True,
                          timeout=timeout, creationflags=NO_WINDOW,
                          env=dict(os.environ, GIT_TERMINAL_PROMPT="0"))


def _python():
    """python.exe rather than pythonw.exe, for pip."""
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe" and (exe.parent / "python.exe").exists():
        return str(exe.parent / "python.exe")
    return sys.executable


def update():
    """Pull the latest code. Returns (changed, message); never raises."""
    if UPDATED in os.environ:  # this is the restarted program: the update already ran
        return False, os.environ[UPDATED]
    if os.environ.get(SKIP):
        return False, ""
    try:
        if _git("rev-parse", "--is-inside-work-tree").returncode:
            return False, "Not updated: this folder isn't a git checkout."
        branch = _git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
        if branch != "main":
            return False, f"Not updated: this folder is on the branch {branch}, not main."
        before = _git("rev-parse", "HEAD").stdout.strip()
        pulled = _git("pull", "--ff-only", "--quiet", "origin", "main", timeout=60)
        if pulled.returncode:
            lines = pulled.stderr.strip().splitlines() or ["git pull failed"]
            why = next((x for x in lines if x.startswith(("error:", "fatal:"))), lines[-1])
            why = (why.split(":", 1)[1] if why.startswith(("error:", "fatal:")) else why).strip().rstrip(":")
            return False, f"Couldn't update ({why}); using the version already here."
        after = _git("rev-parse", "HEAD").stdout.strip()
        if after == before:
            return False, "Uploader is up to date."
        changed_files = _git("diff", "--name-only", before, after).stdout.split()
        if "uploader/requirements.txt" in changed_files:
            subprocess.run([_python(), "-m", "pip", "install", "-q", "-r", str(HERE / "requirements.txt")],
                           capture_output=True, timeout=600, creationflags=NO_WINDOW)
        count = _git("rev-list", "--count", f"{before}..{after}").stdout.strip()
        latest = _git("log", "-1", "--format=%s").stdout.strip()
        return True, f"Uploader updated ({count} new change(s); latest: {latest})."
    except (OSError, subprocess.SubprocessError) as e:
        return False, f"Couldn't update ({e}); using the version already here."


def restart(message, wait):
    """Run this program again with the new code, then exit. wait=True (command line) waits for
    it and exits with its code, so the console stays with it."""
    args = [sys.executable, *sys.argv]
    env = dict(os.environ, **{UPDATED: message})
    if wait:
        sys.exit(subprocess.call(args, env=env))
    subprocess.Popen(args, env=env, cwd=os.getcwd())
    sys.exit(0)
