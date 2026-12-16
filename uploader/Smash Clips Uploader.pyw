"""Smash Clips Uploader: a small window around upload.py.

Double-click this file to open it (.pyw = runs without a console window).
It remembers your recordings folder and settings in uploader_gui.json next to this file.
Everything it does goes through upload.py, so both always behave the same.
"""
import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import tkinter as tk
import webbrowser
from datetime import datetime
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

import self_update

HERE = Path(__file__).resolve().parent
UPLOAD_SCRIPT = HERE / "upload.py"
SETTINGS_FILE = HERE / "uploader_gui.json"
ENV_FILE = HERE / "uploader.env"
VIDEO_EXTS = {".mkv", ".mp4", ".mov", ".webm"}
STAMP = re.compile(r"(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[-.](\d{2})[-.](\d{2})")
AUDIO_CHOICES = {
    "game": ("Game audio only", "game,skip,skip"),
    "all": ("Game + my mic + Discord", "game,mic,discord"),
}
ENCODERS = {
    "Any PC (CPU, slower)": "libx264",
    "NVIDIA graphics card": "h264_nvenc",
    "Intel graphics": "h264_qsv",
    "AMD graphics card": "h264_amf",
}


# --------------------------------------------------------------------------- helpers
def load_settings():
    try:
        return json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_settings(data):
    try:
        SETTINGS_FILE.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except OSError:
        pass


def site_url():
    """SITE_URL from uploader.env, if set (used for the 'Open site' button)."""
    try:
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            if line.strip().startswith("SITE_URL="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


def is_webcam_file(path):
    return "webcam" in path.stem.lower()


def video_files(folder):
    try:
        return [p for p in Path(folder).iterdir() if p.is_file() and p.suffix.lower() in VIDEO_EXTS]
    except OSError:
        return []


def newest_recording(folder):
    games = [p for p in video_files(folder) if not is_webcam_file(p)]
    return max(games, key=lambda p: p.stat().st_mtime, default=None)


def stamp_of(path):
    m = STAMP.search(path.stem)
    if not m:
        return None
    try:
        return datetime(*map(int, m.groups()))
    except ValueError:
        return None


MAX_WEBCAMS = 5


def find_webcams_for(game):
    """The webcam files recorded alongside this game file (up to 5): files with 'webcam' in
    their name, in the same folder or a subfolder, whose time stamp is within 15 s of the
    game's (or, for files without a time stamp in the name, modified within 2 minutes)."""
    folders = [game.parent] + [d for d in game.parent.iterdir() if d.is_dir()]
    cams = [p for d in folders for p in video_files(d) if is_webcam_file(p)]
    game_stamp, game_mtime = stamp_of(game), game.stat().st_mtime
    found = []
    for p in cams:
        stamp = stamp_of(p)
        if game_stamp and stamp:
            close = abs((stamp - game_stamp).total_seconds()) <= 15
        else:
            close = abs(p.stat().st_mtime - game_mtime) <= 120
        if close:
            found.append(p)
    return sorted(found, key=lambda p: p.name.lower())[:MAX_WEBCAMS]


def webcam_label(path, number):
    """'2026-11-30 20-15-03 webcam Mark.mkv' -> 'Mark'; nothing after 'webcam' -> 'Webcam 2'."""
    m = re.search(r"webcam[\s_-]*(.+)$", path.stem, re.IGNORECASE)
    name = m.group(1).strip(" _-") if m else ""
    return name[:40] or f"Webcam {number}"


def default_title(game=None):
    """e.g. "Session Nov 30, 2026", using today's (upload) date."""
    today = datetime.now()
    return f"Session {today:%b} {today.day}, {today.year}"


def python_for_child():
    """Run upload.py with python.exe even when this window runs under pythonw.exe."""
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe" and (exe.parent / "python.exe").exists():
        return str(exe.parent / "python.exe")
    return sys.executable


# --------------------------------------------------------------------------- window
class App:
    def __init__(self, root):
        self.root = root
        self.settings = load_settings()
        self.proc = None
        self.lines = queue.Queue()
        self.mode = None          # "check" or "upload"
        self.duration = 0.0       # game length in seconds, read from upload.py's output
        self.overwrite_last = False

        root.title("Smash Clips Uploader")
        root.minsize(620, 560)
        f = ttk.Frame(root, padding=14)
        f.pack(fill="both", expand=True)
        f.columnconfigure(1, weight=1)
        row = 0

        # Recordings folder + newest recording
        ttk.Label(f, text="Recordings folder").grid(row=row, column=0, sticky="w", pady=3)
        self.folder = tk.StringVar(value=self.settings.get("folder", ""))
        self.folder_entry = ttk.Entry(f, textvariable=self.folder)
        self.folder_entry.grid(row=row, column=1, sticky="ew", padx=6)
        ttk.Button(f, text="Browse…", command=self.pick_folder).grid(row=row, column=2, sticky="ew")
        row += 1
        ttk.Button(f, text="Use newest recording", command=self.use_newest).grid(
            row=row, column=1, sticky="w", padx=6, pady=(2, 10))
        row += 1

        # Files
        ttk.Label(f, text="Game recording").grid(row=row, column=0, sticky="w", pady=3)
        self.game = tk.StringVar()
        self.game_entry = ttk.Entry(f, textvariable=self.game)
        self.game_entry.grid(row=row, column=1, sticky="ew", padx=6)
        ttk.Button(f, text="Browse…", command=self.pick_game).grid(row=row, column=2, sticky="ew")
        row += 1
        self.game_note = ttk.Label(f, text="", foreground="#b36b00")
        self.game_note.grid(row=row, column=1, sticky="w", padx=6)
        row += 1
        # Webcams: one row each (include, name, file, sync offset, remove)
        ttk.Label(f, text="Webcams").grid(row=row, column=0, sticky="nw", pady=3)
        self.cam_box = ttk.Frame(f)
        self.cam_box.grid(row=row, column=1, columnspan=2, sticky="ew", padx=6)
        self.cam_box.columnconfigure(2, weight=1)
        self.cam_rows = []  # dicts: path, use (BooleanVar), label (StringVar), offset (StringVar), widgets
        row += 1
        cam_opts = ttk.Frame(f)
        cam_opts.grid(row=row, column=1, columnspan=2, sticky="w", padx=6, pady=(2, 0))
        self.use_cam = tk.BooleanVar(value=self.settings.get("upload_webcam", True))
        ttk.Checkbutton(cam_opts, text="Upload webcams", variable=self.use_cam,
                        command=self.on_use_cam_changed).pack(side="left")
        self.add_cam_btn = ttk.Button(cam_opts, text="Add webcam…", command=self.pick_cam)
        self.add_cam_btn.pack(side="left", padx=(10, 0))
        self.cam_hint = ttk.Label(cam_opts, foreground="gray")
        self.cam_hint.pack(side="left", padx=(10, 0))
        row += 1

        # Title
        ttk.Label(f, text="Title").grid(row=row, column=0, sticky="w", pady=(10, 3))
        self.title = tk.StringVar()
        ttk.Entry(f, textvariable=self.title).grid(row=row, column=1, columnspan=2, sticky="ew", padx=(6, 0), pady=(10, 3))
        row += 1

        # Audio
        ttk.Label(f, text="Audio on the site").grid(row=row, column=0, sticky="nw", pady=3)
        self.audio = tk.StringVar(value=self.settings.get("audio", "game"))
        audio_box = ttk.Frame(f)
        audio_box.grid(row=row, column=1, columnspan=2, sticky="w", padx=6)
        for key, (label, _) in AUDIO_CHOICES.items():
            ttk.Radiobutton(audio_box, text=label, value=key, variable=self.audio).pack(anchor="w")
        row += 1

        # Advanced
        adv = ttk.LabelFrame(f, text="Advanced", padding=8)
        adv.grid(row=row, column=0, columnspan=3, sticky="ew", pady=10)
        ttk.Label(adv, text="Make previews with").grid(row=0, column=0, sticky="w")
        enc_names = list(ENCODERS)
        saved_enc = self.settings.get("encoder", "libx264")
        self.encoder = tk.StringVar(value=next((n for n in enc_names if ENCODERS[n] == saved_enc), enc_names[0]))
        ttk.Combobox(adv, textvariable=self.encoder, values=enc_names, state="readonly", width=24).grid(
            row=0, column=1, sticky="w", padx=6)
        self.detect = tk.BooleanVar(value=self.settings.get("detect_games", True))
        ttk.Checkbutton(adv, text="Find games automatically (countdown / \"GAME!\")", variable=self.detect).grid(
            row=1, column=0, columnspan=2, sticky="w", pady=(6, 0))
        self.read_players = tk.BooleanVar(value=self.settings.get("read_players", True))
        ttk.Checkbutton(adv, text="Fill in players, characters and winners (reads the screen)",
                        variable=self.read_players).grid(row=2, column=0, columnspan=2, sticky="w")
        row += 1

        # Buttons
        btns = ttk.Frame(f)
        btns.grid(row=row, column=0, columnspan=3, sticky="ew")
        self.check_btn = ttk.Button(btns, text="Check files", command=lambda: self.start("check"))
        self.check_btn.pack(side="left")
        self.upload_btn = ttk.Button(btns, text="Upload", command=lambda: self.start("upload"))
        self.upload_btn.pack(side="left", padx=6)
        self.cancel_btn = ttk.Button(btns, text="Cancel", command=self.cancel, state="disabled")
        self.cancel_btn.pack(side="left")
        self.site_btn = ttk.Button(btns, text="Open site", command=lambda: webbrowser.open(site_url()))
        if site_url():
            self.site_btn.pack(side="right")
        row += 1

        # Progress + log
        self.stage = ttk.Label(f, text="")
        self.stage.grid(row=row, column=0, columnspan=3, sticky="w", pady=(10, 2))
        row += 1
        self.bar = ttk.Progressbar(f, maximum=100)
        self.bar.grid(row=row, column=0, columnspan=3, sticky="ew")
        row += 1
        log_frame = ttk.Frame(f)
        log_frame.grid(row=row, column=0, columnspan=3, sticky="nsew", pady=(8, 0))
        f.rowconfigure(row, weight=1)
        self.log = tk.Text(log_frame, height=12, wrap="word", font=("Consolas", 9), state="disabled")
        scroll = ttk.Scrollbar(log_frame, command=self.log.yview)
        self.log.configure(yscrollcommand=scroll.set)
        self.log.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")

        self.game.trace_add("write", lambda *_: self.on_game_changed())
        # Long paths: keep the end (the file name) in view.
        def show_end(entry):
            entry.icursor("end")
            entry.xview("end")
        for var, entry in ((self.folder, self.folder_entry), (self.game, self.game_entry)):
            var.trace_add("write", lambda *_, e=entry: e.after(50, show_end, e))
            entry.bind("<Configure>", lambda _ev, e=entry: show_end(e))
        root.protocol("WM_DELETE_WINDOW", self.on_close)
        root.after(100, self.pump)

        self.on_use_cam_changed(save=False)
        if not ENV_FILE.exists():
            self.write(f"First set up {ENV_FILE.name} in {HERE} (copy uploader.env.example and fill it in).\n")
        if self.folder.get():
            self.use_newest(quiet=True)

    # ----- picking files
    def pick_folder(self):
        d = filedialog.askdirectory(initialdir=self.folder.get() or None)
        if d:
            self.folder.set(d)
            self.remember()
            self.use_newest()

    def pick_game(self):
        p = filedialog.askopenfilename(initialdir=self.folder.get() or None,
                                       filetypes=[("Videos", "*.mkv *.mp4 *.mov *.webm"), ("All files", "*.*")])
        if p:
            self.game.set(p)
            self.fill_from_game(Path(p))

    def pick_cam(self):
        if len(self.cam_rows) >= MAX_WEBCAMS:
            messagebox.showinfo("Smash Clips", f"At most {MAX_WEBCAMS} webcams per session.")
            return
        start = Path(self.game.get()).parent if self.game.get() else self.folder.get() or None
        p = filedialog.askopenfilename(initialdir=start, filetypes=[("Videos", "*.mkv *.mp4 *.mov *.webm"), ("All files", "*.*")])
        if p and Path(p) not in [r["path"] for r in self.cam_rows]:
            self.add_cam_row(Path(p))

    def add_cam_row(self, path):
        """One webcam row. The name defaults to the text after 'webcam' in the file name; the
        sync offset is remembered per name (e.g. a friend's vdo.ninja cam that's always late)."""
        label = webcam_label(path, len(self.cam_rows) + 1)
        remembered = self.settings.get("cam_offsets", {}).get(label, 0)
        r = {"path": path, "use": tk.BooleanVar(value=True), "label": tk.StringVar(value=label),
             "offset": tk.StringVar(value=str(remembered))}
        i = len(self.cam_rows)
        r["widgets"] = [
            ttk.Checkbutton(self.cam_box, variable=r["use"]),
            ttk.Entry(self.cam_box, textvariable=r["label"], width=12),
            ttk.Label(self.cam_box, text=path.name, foreground="gray"),
            ttk.Label(self.cam_box, text="offset s"),
            ttk.Spinbox(self.cam_box, textvariable=r["offset"], from_=-10, to=10, increment=0.1, width=6),
            ttk.Button(self.cam_box, text="✕", width=3, command=lambda: self.remove_cam_row(r)),
        ]
        for col, w in enumerate(r["widgets"]):
            w.grid(row=i, column=col, sticky="w" if col != 2 else "ew", padx=(0, 6), pady=1)
        self.cam_rows.append(r)
        self.on_use_cam_changed(save=False)

    def remove_cam_row(self, r):
        for w in r["widgets"]:
            w.destroy()
        self.cam_rows.remove(r)
        for i, other in enumerate(self.cam_rows):  # close the gap
            for col, w in enumerate(other["widgets"]):
                w.grid_configure(row=i)
        self.on_use_cam_changed(save=False)

    def clear_cam_rows(self):
        for r in list(self.cam_rows):
            self.remove_cam_row(r)

    def use_newest(self, quiet=False):
        folder = self.folder.get()
        if not folder or not Path(folder).is_dir():
            if not quiet:
                messagebox.showinfo("Smash Clips", "Pick your OBS recordings folder first.")
            return
        game = newest_recording(folder)
        if not game:
            if not quiet:
                messagebox.showinfo("Smash Clips", "No recordings found in that folder.")
            return
        self.game.set(str(game))
        self.fill_from_game(game)

    def fill_from_game(self, game):
        self.clear_cam_rows()
        if game.exists():
            for cam in find_webcams_for(game):
                self.add_cam_row(cam)
        self.title.set(default_title(game) if game.exists() else "")

    def on_use_cam_changed(self, save=True):
        """'Upload webcams' unticked: the webcam rows are greyed out and ignored (still listed,
        so ticking it again needs no re-picking). The choice is remembered."""
        on = self.use_cam.get()
        for r in self.cam_rows:
            for w in r["widgets"]:
                w.configure(state="normal" if on else "disabled")
        self.add_cam_btn.configure(state="normal" if on else "disabled")
        if not on:
            hint = "Only the game recording will be uploaded."
        elif not self.cam_rows:
            hint = "No webcam files found for this recording."
        else:
            hint = "Offset: + seconds if that cam is late."
        self.cam_hint.configure(text=hint)
        if save:
            self.remember()

    def on_game_changed(self):
        uploaded = self.settings.get("uploaded", [])
        self.game_note.configure(text="✓ Already uploaded" if self.game.get() in uploaded else "")

    def remember(self):
        self.settings.update(
            folder=self.folder.get(), audio=self.audio.get(),
            encoder=ENCODERS.get(self.encoder.get(), "libx264"), upload_webcam=self.use_cam.get(),
            detect_games=self.detect.get(), read_players=self.read_players.get(),
        )
        offsets = self.settings.setdefault("cam_offsets", {})
        for r in self.cam_rows:  # remember each webcam's offset by its name
            if r["label"].get().strip():
                offsets[r["label"].get().strip()] = self.offset_of(r)
        save_settings(self.settings)

    @staticmethod
    def offset_of(r):
        try:
            return float(r["offset"].get())
        except ValueError:
            return 0.0

    # ----- running upload.py
    def start(self, mode):
        game = Path(self.game.get())
        if not game.is_file():
            messagebox.showerror("Smash Clips", "Pick the game recording first.")
            return
        cams = [r for r in self.cam_rows if r["use"].get()] if self.use_cam.get() else []
        missing = [r["path"].name for r in cams if not r["path"].is_file()]
        if missing:
            messagebox.showerror("Smash Clips", f"Webcam file not found: {missing[0]}. Remove it with ✕.")
            return
        if mode == "upload" and str(game) in self.settings.get("uploaded", []):
            if not messagebox.askyesno("Smash Clips", "This recording was already uploaded. Upload it again as a new session?"):
                return
        self.remember()
        args = [python_for_child(), "-u", str(UPLOAD_SCRIPT), "--game", str(game),
                "--tracks", AUDIO_CHOICES[self.audio.get()][1],
                "--encoder", ENCODERS[self.encoder.get()]]
        for i, r in enumerate(cams):
            args += ["--webcam", str(r["path"]), "--webcam-label", r["label"].get().strip() or f"Webcam {i + 1}",
                     "--webcam-offset", str(self.offset_of(r))]
        if self.title.get().strip():
            args += ["--title", self.title.get().strip()]
        if not self.detect.get():
            args.append("--no-detect-games")
        if not self.read_players.get():
            args.append("--no-read-players")
        if mode == "check":
            args.append("--check")

        self.mode = mode
        self.duration = 0.0
        self.clear_log()
        self.set_busy(True)
        self.bar.configure(mode="determinate", value=0)
        self.stage.configure(text="Checking files…" if mode == "check" else "Starting…")
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1")
        env[self_update.SKIP] = "1"  # the window already updated when it opened
        try:
            self.proc = subprocess.Popen(args, cwd=HERE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                         stdin=subprocess.DEVNULL, creationflags=flags, env=env,
                                         start_new_session=(os.name != "nt"))
        except OSError as e:
            self.write(f"Couldn't start the uploader: {e}\n")
            self.set_busy(False)
            return
        threading.Thread(target=self.read_output, args=(self.proc,), daemon=True).start()

    def read_output(self, proc):
        """Reads upload.py's output in chunks. ffmpeg and the upload progress redraw one line
        with carriage returns (\\r); those are passed on as 'replace the last line'."""
        buf = ""
        while True:
            chunk = proc.stdout.read1(4096) if hasattr(proc.stdout, "read1") else proc.stdout.read(1)
            if not chunk:
                break
            buf += chunk.decode("utf-8", errors="replace")
            while True:
                m = re.search(r"[\r\n]", buf)
                if not m:
                    break
                text, sep, buf = buf[:m.start()], buf[m.start()], buf[m.end():]
                if sep == "\r" and buf.startswith("\n"):
                    buf, sep = buf[1:], "\n"
                self.lines.put((text, sep))
        if buf:
            self.lines.put((buf, "\n"))
        self.lines.put((None, proc.wait()))

    def pump(self):
        try:
            while True:
                text, extra = self.lines.get_nowait()
                if text is None:
                    self.finished(extra)
                else:
                    self.handle_line(text, replace=(extra == "\r"))
        except queue.Empty:
            pass
        self.root.after(100, self.pump)

    def handle_line(self, text, replace):
        m = re.search(r"game:\s+\d+x\d+ .*?([\d.]+) min", text)
        if m:
            self.duration = float(m.group(1)) * 60
        if text.startswith("== "):
            self.stage.configure(text=text.strip("= ").strip())
            self.bar.configure(value=0)
        elif text.startswith("Uploading"):
            self.stage.configure(text="Uploading…")
        m = re.search(r"time=(\d+):(\d+):([\d.]+)", text)
        if m and self.duration:
            done = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
            self.bar.configure(value=min(100, done * 100 / self.duration))
        m = re.match(r"\s+(\d+) of (\d+) game\(s\) read", text)
        if m and int(m.group(2)):
            self.bar.configure(value=min(100, int(m.group(1)) * 100 / int(m.group(2))))
        m = re.match(r"\s+(\d+) min of audio checked", text)
        if m and self.duration:
            self.bar.configure(value=min(100, int(m.group(1)) * 60 * 100 / self.duration))
        m = re.match(r"\s+(.+?):\s+(\d+)% of ([\d.]+) GB", text)
        if m:
            self.stage.configure(text=f"Uploading {m.group(1)} ({m.group(3)} GB)")
            self.bar.configure(value=int(m.group(2)))
        self.write(text, replace=replace)

    def finished(self, code):
        self.proc = None
        self.set_busy(False)
        if code == 0 and self.mode == "upload":
            self.stage.configure(text="Done! The session is on the site.")
            self.bar.configure(value=100)
            uploaded = self.settings.setdefault("uploaded", [])
            if self.game.get() not in uploaded:
                uploaded.append(self.game.get())
            save_settings(self.settings)
            self.on_game_changed()
        elif code == 0:
            self.stage.configure(text="Files look good. Press Upload when ready.")
        elif self.mode == "cancelled":
            self.stage.configure(text="Cancelled. Nothing was added to the site.")
        else:
            self.stage.configure(text="Something went wrong; see the messages below.")

    def cancel(self):
        if not self.proc:
            return
        if not messagebox.askyesno("Smash Clips", "Stop now? Nothing will be added to the site."):
            return
        self.mode = "cancelled"
        self.cancel_now()

    def on_close(self):
        if self.proc:
            if not messagebox.askyesno("Smash Clips", "An upload is running. Stop it and close?"):
                return
            self.mode = "cancelled"
            self.cancel_now()
        self.remember()
        self.root.destroy()

    def cancel_now(self):
        """Stop upload.py and the ffmpeg it started."""
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), capture_output=True)
        else:
            os.killpg(self.proc.pid, signal.SIGTERM)

    # ----- small UI helpers
    def set_busy(self, busy):
        self.check_btn.configure(state="disabled" if busy else "normal")
        self.upload_btn.configure(state="disabled" if busy else "normal")
        self.cancel_btn.configure(state="normal" if busy else "disabled")

    def clear_log(self):
        self.log.configure(state="normal")
        self.log.delete("1.0", "end")
        self.log.configure(state="disabled")
        self.overwrite_last = False

    def write(self, text, replace=False):
        self.log.configure(state="normal")
        if self.overwrite_last:  # the previous line was a progress line: redraw it in place
            self.log.delete("end-1c linestart", "end-1c")
        self.log.insert("end", text.rstrip("\n") + ("" if replace else "\n"))
        self.overwrite_last = replace
        self.log.see("end")
        self.log.configure(state="disabled")


def main():
    changed, update_note = self_update.update()  # the latest code from GitHub
    if changed:
        self_update.restart(update_note, wait=False)
    root = tk.Tk()
    try:
        ttk.Style().theme_use("vista" if os.name == "nt" else "clam")
    except tk.TclError:
        pass
    app = App(root)
    if update_note:
        app.write(update_note)
    root.mainloop()


if __name__ == "__main__":
    main()
