# Contributing to Smash Clips

Thanks for helping out! This is a small private clip site for our Smash sessions. Changes
come in as pull requests and get reviewed before they're merged.

> **Heads up:** whatever is merged into `main` goes live on the real site within about two
> minutes (the server pulls `main` automatically). That's why every change goes through a
> pull request, and why you'll never need (or get) the real passwords or storage keys.

## How it fits together

- **`uploader/`** runs on the PC that records. It makes small browser previews with
  ffmpeg and uploads them plus the full-quality recordings to storage.
  - `upload.py`: the uploader (command line)
  - `detect_games.py`: finds each game's start and end by sound
  - `read_games.py`: reads each game's players, characters, mode, winner, KOs and damage off the screen
    (RapidOCR). It uses `server/app/games.py` for the site's own rules, so it writes
    `games.json` exactly as the Games tab would. Try it with
    `python uploader/read_games.py recording.mkv`
  - `mii_samples/`: what each Mii fighter looks like on the versus screen (a Mii shows its
    own name there, so its picture is used instead). Add one with `dev/add_mii_sample.py`
  - `Smash Clips Uploader.pyw`: a window around `upload.py`
- **`server/`** is the website: Python (FastAPI) + ffmpeg in Docker.
  - `app/main.py`: all routes: login, sessions, clip jobs, share links, admin
  - `app/clipper.py`: builds the ffmpeg command that cuts a clip
  - `app/storage.py`: talks to storage (S3-compatible); also describes the bucket layout
  - `app/auth.py`: password logins (signed cookies)
  - `app/config.py`: every setting, read from environment variables
  - `app/static/`: the pages. Plain HTML, CSS and JavaScript, **no build step**
- **`deploy/`** sets up the server and auto-deploys `main`. You won't usually touch it.

The README explains the design choices in plain language.

## Run it on your own computer

You need **Python 3.10+**, **ffmpeg** and **git**.

| | Install |
|---|---|
| Windows | `winget install Python.Python.3.12` and `winget install Gyan.FFmpeg` (then open a new terminal) |
| Mac | `brew install python ffmpeg` |
| Linux | e.g. `sudo apt install python3 python3-venv ffmpeg` |

Then, from the repo folder:

```bash
python -m venv .venv
```

Activate it: `.venv\Scripts\activate` on Windows, `source .venv/bin/activate` on Mac/Linux.

```bash
pip install -r dev/requirements.txt
```
```bash
python dev/run_local.py
```

Open **http://localhost:8000** (password `test`; admin page at `/admin`, password `admin`).

`run_local.py` starts a fake storage server in memory, makes a 2-minute test recording
(colour bars; three audio tracks are tones: game = low, mic = middle, Discord = high, plus
two markers and two webcam files, "Sam" and "Mark") and uploads it with the real uploader. Nothing touches the
real site. Stopping it (Ctrl+C) forgets everything; the next start makes a fresh session.

**While it runs:** edit anything in `server/app`, save, refresh the browser. Python changes
restart the server automatically (a second or two).

To try the uploader window against your local site, point it at the fake storage by
copying `dev/.work/uploader.env` to `uploader/uploader.env` while `run_local.py` is running.

## Making a change

1. **Fork** the repo on GitHub (button at the top right), then clone your fork.
2. Make a branch: `git checkout -b my-feature`.
3. Make the change and try it with `python dev/run_local.py`, on a phone-sized window
   too (browser dev tools → device toolbar). Friends use this on phones.
4. Quick checks:
   ```bash
   python -m compileall -q server/app uploader dev
   ```
   and, if you have Node: `node --check server/app/static/app.js`
5. Commit, push to your fork, and open a **pull request** to `pprct/smash-clips`.
   Say what it does, how you tested it, and add a screenshot for anything visual.

Small, focused pull requests get merged fastest. For anything big, open an issue first to
check it's wanted.

## House rules

- **Keep it simple.** Plain HTML/JS (no frameworks or build tools), a small Python server,
  as few new dependencies as possible. If you add one, pin its version in
  `server/requirements.txt` (or `uploader/requirements.txt`) and say why in the PR.
- **Settings go in `server/app/config.py`** as environment variables with a short comment
  and a sensible default (and a commented line in `.env.example`), not hard-coded.
- **Bump the `?v=N`** on the `<link>`/`<script>` tags in the HTML files whenever you change
  a CSS or JS file, so browsers (especially phones) don't keep an old copy.
- **Everything must stay behind the login.** New routes are protected automatically by the
  middleware in `main.py`; don't add paths to the public list without a good reason.
  Admin-only API routes go under `/api/admin/`.
- **Never commit secrets.** `.env` and `uploader/uploader.env` are git-ignored; keep it
  that way, and don't paste keys or passwords into issues or PRs.
- **Don't break existing data.** Sessions and clips are JSON files in storage
  (`session.json`, `clips/<id>.json`). If you add a field, old files won't have it, so
  read it with a default (`data.get("new_field", default)`).
- **Mobile-friendly:** large tap targets, text inputs at 16px or larger, works at phone width.

## Ideas that would be welcome

See "Phase 2 plan" in the README: a Discord `!clip` bot, splitting sets into games by
spotting the "GAME!" screen, per-track audio in the preview, picking the webcam corner per
clip.
