# Smash Clips

A private clip site for our Smash sessions. Upload a recording, scrub through it in the
browser, pick In/Out, choose which video and audio to include, and get a share link.

```
 Your PC (OBS)                        Storage (Spaces or R2)            Droplet (Docker)
 ─────────────                        ──────────────────────            ────────────────
 game.mkv ──┐                          sessions/<id>/original/*  ◀─────── ffmpeg reads only the
 webcam.mkv ┴─ upload.py ─────────────▶ sessions/<id>/preview/*            seconds it needs
             (makes previews,          sessions/<id>/session.json          │
              uploads everything)      clips/<clip>/name.mp4     ◀──────── uploads finished clip
                                              ▲                            │
 Friends' browsers ── password ──▶ site ──────┘ (videos stream straight    ▼
                                                 from storage)          /c/<clip> share link
```

## How it works, in plain language

- **One full-quality video per game.** The uploader cuts each recording into back-to-back
  pieces: one per game (from a few seconds before the countdown to after the win screen) and one
  per stretch between games (menus, character select). The cuts are lossless copies at
  keyframes, so together the pieces are exactly the recording, with nothing stored twice. The
  player shows one game at a time and keeps the next and previous games loaded, so switching
  games is instant. Times everywhere (games, clips, notes) stay on the session's own timeline.
  See `server/app/pieces.py`.
- **Between-game footage is deleted after 30 days** by a storage rule on the `between/` folder
  (`python upload.py --expire-between 30`). If a game is added or stretched into that footage on
  the site first, the server copies that piece into the session's own folder, so it's kept.
- **No light preview any more** (Dec 2026). The uploader still makes a 720p copy on your PC to read
  players and characters from, but doesn't upload it. Sessions uploaded before then keep their one
  big original and preview, and the player and clipper still handle them; recordings browsers
  can't play as they are (not H.264 + AAC) still go up that way, and `--single-file` forces it.
- **Cutting happens on your PC, not the server.** Your PC already has the files and a
  much stronger CPU/GPU than a cheap droplet.
- **The server never streams the big videos itself.** The site hands your browser a temporary,
  private link straight into storage (a "presigned URL"). The droplet's bandwidth and CPU are
  only used for making clips.
- **Clips are cut by asking storage for just the bytes needed.** ffmpeg jumps to the In point
  inside the original over HTTPS (storage supports "range requests"), so a 30-second clip
  from a 3-hour recording reads a few dozen MB, not the whole file. (Measured: a 5-second
  clip from 9 minutes into a test file read 8 MB.)
- **Clips without webcams are copied, not re-encoded** (the fast path): the game video goes into
  the clip as is, so it's made in a second or two at the recording's exact quality. The cut is
  still frame-accurate: the MP4 is marked to start playing exactly at In, even though the copy
  begins at the keyframe before it. A single AAC audio track is copied too; mixed tracks are
  re-encoded (audio only, cheap). This needs an H.264 recording; anything else (e.g. HEVC) is
  re-encoded instead so clips play everywhere.
- **Clips with webcams are re-encoded** (H.264 + AAC MP4, plays everywhere), because placing
  webcams on the picture needs it. That takes a minute or two on a small server.
- **Game-only sessions** (no webcams, one audio track) hide the "Include in clip" options: the
  page is just In/Out and Make clip.
- **No database.** Each session is a folder in the bucket with a `session.json`, and each clip
  gets a small JSON file. Nothing extra to run, back up, or migrate.
- **Three levels of login.** **Pro** (the owner's Discord account, or the old admin password),
  **Standard** (friends who log in with Discord from an invite link) and **viewers** (the shared
  `SITE_PASSWORD`: watch and filter, but can't change anything; the server refuses edits from
  them). Logins are signed cookies that last 30 days. Accounts live in `users.json` in the bucket
  (no database). Changing `SITE_PASSWORD` logs viewers out.
- **Share links** look like `https://your.site/c/Xk3...`. Each one forwards to a fresh
  temporary storage link, so links pasted in Discord keep working. They need the site
  password (someone not logged in gets the login page, then the clip).
- **Public clips.** "Make public" on a clip (on the site or the Storage tab) lets anyone with
  its link watch it without the password, e.g. for Discord previews. "Make private" undoes
  it; a viewer who already opened the link keeps the storage link it forwarded them to until
  that expires (`PRESIGN_SECONDS`, 6 hours by default). Set `PUBLIC_CLIP_LINKS=true` to make
  every clip public at once.
- **Caddy** sits in front of the app and gets a free HTTPS certificate automatically.

## Files

```
smash-clips/
├── docker-compose.yml        app + Caddy
├── Caddyfile                 HTTPS front door
├── CONTRIBUTING.md           how to run it locally and submit changes
├── dev/run_local.py          the whole site on your computer, with fake storage
├── .env.example              server settings (becomes /opt/smash-clips/.env on the droplet)
├── deploy/
│   ├── cloud-init.sh         first-boot script given to the droplet
│   ├── install.sh            one-time setup: swap, Docker, .env, auto-update timer
│   ├── update.sh             every 2 min: pull from GitHub, rebuild if changed
│   └── smash-clips-update.{service,timer}
├── server/
│   ├── Dockerfile            Python 3.12 + ffmpeg
│   ├── requirements.txt
│   └── app/
│       ├── main.py           routes: login, sessions, clip jobs, share links
│       ├── config.py         every setting (env vars, with comments)
│       ├── auth.py           password → signed cookie
│       ├── storage.py        Spaces/R2 access; describes the bucket layout
│       ├── clipper.py        builds + runs the ffmpeg command
│       ├── analysis.py       Analysis notebooks: snaps (stills/GIFs) and the Word export
│       └── static/           index.html, login.html, app.js, style.css (no build step);
│                             icons/ = character head icons (from SmashWiki's SSBU head icons)
└── uploader/
    ├── Smash Clips Uploader.pyw   the upload window (double-click it)
    ├── upload.py             run on your PC after a session (the window uses this)
    ├── detect_games.py       finds each game's start and end by sound
    ├── read_games.py         reads each game's players, characters and winner off the screen
    ├── requirements.txt
    └── uploader.env.example  storage keys → copy to uploader.env
```

## OBS setup

- **Settings → Output → Recording → Audio Track**: tick 1, 2, 3.
  Then in **Advanced Audio Properties**: game capture on track 1 only, your mic on track 2 only,
  Discord (Application Audio Capture) on track 3 only. If you also want a "everything" track,
  put it on track 4 and pass `--tracks game,mic,discord,skip` to the uploader.
- **Only the audio you name is uploaded.** Tracks marked `skip` in `--tracks` (or left off
  the end) never leave your PC, not even in the full-quality original: the uploader makes a
  lossless copy without them first (it needs as much free space next to the recording as
  the recording itself). `--tracks game` uploads game audio only. To upload every track
  anyway, pass `--keep-all-tracks`. Sessions uploaded before this have all their tracks in
  the original; to replace it with one that has only the named tracks:
  ```bash
  python upload.py --game "path\to\recording.mkv" --replace-original <session id>
  ```
  Add `--keep-tracks game` to keep game audio only, even where the site used mic or Discord
  too. `python dev/audio_tracks_report.py` (add `--game-only` for that) lists which
  sessions still need it and prints the command for each.
  Add `--recode 10000` to also re-encode the video at that bitrate (kbps), to shrink a
  recording made at a higher one. The original becomes an MP4 (so it plays in HD on the
  site); `--encoder h264_nvenc` (NVIDIA), `h264_qsv` (Intel) or `h264_amf` (AMD) is much
  faster than the default CPU encoder.
- **Format**: MKV or Hybrid MP4 both work. MKV is the safest choice (it survives crashes and
  seeks well). The uploader automatically and losslessly fixes any MP4 that ended up
  *fragmented* (e.g. a crashed Hybrid MP4), because the server can't jump around in those.
- **Keyframe interval** 1–2 s, as you planned. It makes clipping faster.
- **Webcams (0–5)**: a Source Record filter on each webcam source, set to record when the main
  recording starts. That includes friends' cams brought in with vdo.ninja as Browser sources.
  End each filter's file name with `webcam <name>`, e.g. `%CCYY-%MM-%DD %hh-%mm-%ss webcam Mark`:
  the uploader finds them by the word "webcam" and the time, and uses `<name>` as the label.
  If a cam is out of sync (vdo.ninja is often a bit late), measure the gap once (e.g. a clap)
  and set its offset in the upload window (remembered per name), or pass `--webcam-offset`
  (seconds that webcam started *after* the game; negative if before).

## Using it

### 1. One-time on your PC
Install Python 3.10+ and ffmpeg (`winget install Gyan.FFmpeg`), then:
```bash
cd uploader
```
```bash
pip install -r requirements.txt
```
Copy `uploader.env.example` to `uploader.env` and fill in the storage keys.

The uploader keeps itself up to date: each time the window opens (or `upload.py` runs from the
command line) it pulls the latest code from GitHub with `git pull --ff-only`, reinstalls the
requirements if they changed, and restarts itself if anything new came down. With no internet,
or local changes in the folder that a pull would clash with, it says so and carries on. To
skip it: `--no-update`, or set `SMASH_CLIPS_NO_UPDATE=1`.

### 2. After each session: the upload window
Double-click **`Smash Clips Uploader.pyw`** (in `uploader/`). The first time, pick your OBS
recordings folder; it's remembered. Then:
1. **Use newest recording** fills in the game recording, finds the matching webcam file
   (a file with "webcam" in its name, recorded at the same time) and suggests a title.
2. Choose the audio: **Game audio only** or **Game + my mic + Discord**. Untick
   **Upload webcam** to upload the game recording only (remembered for next time).
3. **Check files** (a few seconds: confirms resolution, audio tracks, webcam), then **Upload**.

It shows progress, can be cancelled (nothing is added to the site), and marks recordings it
already uploaded. If you have an NVIDIA card, set **Advanced → Make previews with** to it:
much faster. Tip: right-click the file → Send to → Desktop (create shortcut).

Prefer the command line? Same thing:
```bash
python upload.py --game "D:\OBS\2026-11-28 20-01-12.mkv" --webcam "D:\OBS\2026-11-28 20-01-12 webcam.mkv" --title "Friday netplay"
```
Several webcams: repeat `--webcam` (with optional `--webcam-label` / `--webcam-offset` in the same
order). Useful options: `--encoder h264_nvenc` (much faster previews on an NVIDIA GPU; `h264_qsv` for
Intel, `h264_amf` for AMD), `--webcam-offset 0.4`, `--dry-run`. The session shows up on the
site when the upload finishes.

### The session page
On a computer, the player, timeline and clip controls stay on the left and never scroll away; a
**Now playing** bar above the video names the game on screen (‹ › jump between games). The
right-hand sidebar has two tabs that scroll on their own:
- **Clips**: newest first (or **This game** / **In order**), with thumbnails; tap a thumbnail to
  play that clip in the player.
- **Games**: every game with its matchup, times, winner and clip count; the game on screen is
  highlighted and the list follows the video. Tap a game to edit it right there.

On a phone, the Now playing bar, video, timeline and play buttons stay pinned at the top while the
rest of the page scrolls underneath.

### 3. Making a clip
Open a session, play or scrub, press **Set In** (`I`) and **Set Out** (`O`). The bar under the
video shows the In→Out range: click/drag it to seek, drag the **IN**/**OUT** flags to adjust them
(the video follows, so you see the exact frame). Yellow ticks are markers. Fine-tune with the
±frame/±second buttons (`,` and `.` step one frame), check **Play In→Out**, tick what to
include, then **Make clip**. The clip shows up in the list with Watch / Download / Copy link.
Each webcam has its own checkbox; drag a webcam to move it and drag its corner to resize it.
The clip uses exactly the layout you see (remembered per session in your browser; **Reset layout**
puts them back). With **Game video** unticked, the webcams are placed on black. The preview always
plays all audio mixed; only the checked tracks go in the clip.

### 4. Admin mode
Log in at `https://<your site>/admin` with the admin password (`ADMIN_PASSWORD` in the droplet's
`.env`; empty = admin off). The admin login lasts 7 days and also opens the normal site, which
then shows a red **Admin** tag at the top and adds, for admins only:
- a **Storage** tab: how much storage each session and clip uses; delete whole sessions
  (recordings, previews and their clips; you type DELETE to confirm) or single clips; rename
  sessions and clips (renaming a clip also renames its download file; links keep working).
  Deleting can't be undone, and links to deleted clips stop working.
- **Sweat mode** in Stats.
- a **Session / Recap** switch on each session (the recap: the night's highlights, a win/loss
  square per player per game, everyone's record and characters, team-ups, clips and odds and ends).

Log out (top right) ends every login. Your friends' password doesn't open admin mode.

### 4b. Discord logins and the People tab
1. At https://discord.com/developers/applications make a **New Application** (any name, e.g.
   Smash Clips). On its **OAuth2** page copy the **Client ID**, **Reset Secret** and copy the
   **Client Secret**, and under **Redirects** add `https://<your site>/auth/discord/callback`.
2. Put them in the droplet's `.env` as `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`, then
   restart (`docker compose up -d`).
3. Log in at `/admin`, open the **People** tab, type your player name, tick **This is me (Pro)**
   and make an invite link. Open it and log in with Discord: your account is now Pro.
4. Make an invite link for each friend (optionally with their player name) and send it to them.
   Links work once, for 7 days. On first login, anyone without a name is asked "Which player
   are you?". The People tab can change names, log someone out everywhere, or remove them.
5. Once you're in with Discord you can empty `ADMIN_PASSWORD`. The site only asks Discord for
   the account's id, name and avatar (scope `identify`); it never sees Discord passwords.

### 5. Games found automatically
While checking/uploading, the uploader listens to the game audio track for Smash's
"3, 2, 1, GO!" countdown and the "GAME!" call (`uploader/detect_games.py`, needs numpy) and adds
**Game 1, Game 2…** markers (green = start, orange = end on the timeline). Next to each game,
**✂ Clip game** sets In/Out to that whole game (1 s before the countdown's "3" to just after
the win screen). A game's start is placed 1 s + 10 frames after the "3", once the loading tip has
cleared, so **Go** shows the players' names and characters. It takes well under a minute for a 2-hour session; untick **Find games automatically**
in the upload window (or pass `--no-detect-games`) to skip it.

"GAME!" is the most reliable sound, so each sound vouches for the other: if a game's end is
found but its countdown didn't clear the bar, the stretch before that end is searched again
with a lower bar (and the same for a start without an end). Tested on 32 real games over two
sessions: all found, each start and end paired.

To add game markers to a session that's already uploaded (e.g. after a detection update),
without uploading it again:
```bash
python upload.py --game "path\to\recording.mkv" --tracks game,skip,skip --redetect <session id>
```
The session id is in the site's address (`#/s/<id>`). OBS hotkey markers are kept.

A game's end is placed on the "GAME!" text (the sound matches about 1.5 s earlier, so the end is
moved by `END_LATER` in `detect_games.py`; sessions uploaded before Dec 6 2026 have ends ~1.5 s
early until they're re-cut, see below).

### 5c. Cutting older sessions into a video per game
Sessions uploaded before Dec 2026 are one big file. With their recordings still on your PC:
```bash
python upload.py --recut-folder "C:\path\to\recordings" --tracks game,skip,skip
```
It finds each session's recording by file name, checks it's the same length, cuts it into pieces
and uploads them. Games edited on the site stay as they are; game ends nobody moved go 1.5 s later.
Add `--dry-run` to see the pieces first, or use `--recut <session id> --game <file>` for one.
The old big file and preview are kept until you check the session and run
`python upload.py --delete-replaced <session id>` (it asks before deleting).

The reference sounds are in `uploader/game_sounds.npz`, built from 32 real games with
`dev/make_game_sounds.py` (its help explains how to rebuild them with more). Not tested yet:
Sudden Death, replays, training mode, other modes.

### 5b. Players, characters and winners filled in automatically
Once the games are found, the uploader reads each one's screens (`uploader/read_games.py`,
with RapidOCR, from `requirements.txt`; it runs offline) and fills in the Games tab:
- **Players and characters** from the versus screen before each game. It prints every
  fighter's name, so new characters and costumes need no setup. Nicknames are matched to the
  site's list of everyone who's played.
- **Mode**: 2 players = 1v1, 3 = free-for-all, 4 = teams if the name colours pair up
  (otherwise free-for-all). Teams go on the site's Red and Blue sides.
- **Winner** from the victory banner ("RED TEAM", or the winner's character), else the
  results screen's "1".
- **KOs, falls, self-destructs and damage dealt** from each player's results panel (the stock
  icons under "KOs" and "Falls", or the plain numbers on the "Out at 3:36" version of the
  screen, which has no damage). A panel disappears the moment its player presses A, sometimes
  after one or two frames, so once the screen (or its "READY FOR THE NEXT BATTLE") is spotted
  every frame around it is read, and a number counts once two frames agree. A panel seen on
  a single frame still gives its damage and SDs; its KOs and falls are only kept if the
  game's totals add up exactly (sparkles on a panel's first frame can pass for a stock
  icon). Every fall is someone's KO or a self-destruct, so the totals must add up, and in a
  1v1 or teams game each side's KOs must match the other side's falls; if not, none of that
  game's numbers are used. If everyone skips the screen before it shows, the game gets no
  stats. Panels are matched to players by nickname (a "P4" stuck to it is ignored), else by
  character, else by the nickname shown while the panel slid in.
- **Random picks** (🎲) from the last character select screen before the versus screen (or
  the online arena's "Ready to Fight" screen): a player whose card says "Random" is marked,
  and their character is what Random gave them. Screens that were backed out of without a
  game don't count. Tap 🎲 in the Games tab's editor to fix one. For sessions uploaded
  before this: `python dev/backfill_random.py` (dry run; add `--save` to write).

It never guesses: anything it can't read is left empty, and it only fills in what's empty (a
game someone already edited keeps their changes). A nickname that matches nobody is left
empty with **Who's this?** and what was on screen. Pick who it is (or add them as someone
new) and the site remembers that spelling, so they're recognised next time.

Untick **Fill in players, characters and winners** in the upload window (or pass
`--no-read-players`) to skip it; `--redetect` (above) also fills in an uploaded session's
games. Quick test on a recording: `python read_games.py recording.mkv`.

Tested on 36 games: a 30-game night of 1v1s and 3-player free-for-alls, and six 2v2/1v1
games with nine people, read online. Every player, character, mode and winner came out right.
Not handled: more than 4 players, timed battles and uneven teams.

KOs and damage, tested on 64 recorded games (Dec 1-3): 61 showed the results screen (3 were
skipped by everyone before it appeared), and 49 had every panel read. In all 49 the KOs,
falls and self-destructs add up, and the 10 games checked by eye against the screen were
right on every number. Panels someone skipped within a fraction of a second are left empty
(164 of 191 player results read). Reading the results screen adds about half a minute per
game.

Dec 16 update (every frame around the screen): Dec 15's three empty games read in full, and
re-reading Dec 2-3 gave the same numbers as before plus some that were missing.

Sessions uploaded before this have no KOs or damage. `python dev/backfill_stats.py` reads
them from the recordings in storage (dry run first: it only prints; add `--save` to write).
It only reads games that are missing numbers (`--all` for every game), and for sessions cut
into per-game pieces it copies the seconds after each game out of the pieces, so it needs
ffmpeg and the "between" pieces (kept 30 days).

### 6. Players and games (anyone can edit; changes save by themselves)
- **Players tab**: who played in this session. Add people from a list of everyone who's ever
  played, or type a new name. A player who's in a game can't be removed until they're taken out
  of it.
- **Games tab**: tap a game to jump to its start and open its details (▾ opens/closes without
  jumping). In a game:
  - **Name**, **Start/End** (**Go**; **Edit** unlocks a time: **Set to playhead**, or drag its
    S/E flag on the timeline).
  - **Players**: **+ Add player** on an empty game adds two rows. Names come only from the
    session's Players tab and characters only from the real fighter list (type to search);
    anything else is put back, with a note.
  - With **4 players**: **Teams** (default; coloured edge per player, tap the dot to switch
    sides) or **Free-for-all**. **Winner**: a player's trophy, or "Sam & Ana won".
  - **Reset** clears the name, players, characters and winner and puts the start/end back to
    what the uploader detected; **Delete** removes the game (its clips stay).
- Every change saves a moment later ("All changes saved"). If two people change the same
  session at once, the second is told and shown the latest version instead of overwriting it.
  Every saved version is kept in `sessions/<id>/games-history/`.

Each clip shows the game it **starts** in (from 5 s before that game's start), with its players,
characters and winner as they are now: details added or fixed later show up on existing clips.

### 7. Stats and Find (home page tabs)
The home page has three tabs: **Sessions**, **Stats** and **Find**. Both Stats and Find read
every session's games and clips (`/api/library`, cached for 2 minutes; **Refresh** fetches now).
The filters are kept in the address, so a view can be bookmarked or pasted to a friend.
- **Stats** has two views. Everyone sees Fun mode; Sweat mode is only for whoever is logged in
  with the admin password (the switch at the bottom of the page shows only for them, and the
  server leaves out who won each game from everyone else's copy of the game list):
  - **🎉 Fun mode** (default): totals, starting with everyone, and nothing about who's better.
    Filter by player, character, mode and dates. Games played, KOs, characters played and
    clips; players by games (split by mode) or KOs; characters by games or KOs, coloured by who
    played them; games per week or month.
  - **💪 Sweat mode**: pick a **Player**, and optionally what they're **Playing as**, who
    they're playing **Against** and that player's **character**, plus the mode (1v1 by
    default) and dates. Games, win–loss record, win rate (games with no winner set don't
    count), KOs for/against; breakdowns by character, opponent and opponent's character;
    win rate per week or month; and the games themselves (tap one to open it at its start).
    **Show** win rate or total wins, **Sort by** win rate, wins or games, and **At least**
    N games hides small samples. With no player picked, every player is ranked. Admin only: log in at `/admin` first (the admin login lasts 7 days
    per browser).
  KOs and damage show once games have them (`kos`, `falls`, `sds` and `damage` per player in
  `games.json`, filled in by the uploader from the results screen; they can't be typed in on
  the site). For now only Pro accounts see them: the damage tiles on Stats and the "Results
  screen" line in a game's details on the Games tab.
- **Find**: clips or games by **character**, **player** (with a character: that player as that
  character), dates, and words in clip titles, session names and player names. Tapping a clip
  or game opens its session at that moment (`#/s/<id>?t=<seconds>`).

## Hosting and costs (approximate, check current prices)

| Piece | Recommendation | Approx. cost |
|---|---|---|
| Server | DigitalOcean Droplet, Basic **1 vCPU / 1 GB** (`s-1vcpu-1gb`), NYC3, plus 2 GB swap | $6/mo |
| Storage | **DO Spaces** in the same region (one bill, low latency for clipping) | $5/mo incl. 250 GB + 1 TB transfer, then ~$0.02/GB |
| Alternative | **Cloudflare R2**: no download fees, ~$0.015/GB-month | cheaper once you store over ~1 TB |
| Domain | free `<ip-with-dashes>.sslip.io` (a public service that turns an IP into a name, so HTTPS works), or your own | free / ~$10/yr |

Storage is what grows. 1080p60 at ~20 Mbps is ~9 GB/hour plus ~1–2 GB/hour of webcam, so
weekly 3-hour sessions add ~130 GB/month. Switching between Spaces and R2 is only a change of
the `S3_*` settings. The code is the same.

The $6 droplet is idle most of the time (videos stream straight from storage). Making a clip is
the only heavy work: on 1 vCPU, expect very roughly 1–2 minutes for a 30 s 1080p60 clip with the
overlay. Clips queue one at a time (`MAX_PARALLEL_CLIPS`). If that's too slow, set
`CLIP_PRESET=superfast` or resize the droplet's CPU/RAM (about a minute, and reversible).

## Deploying

### How deploys work
The droplet updates itself: every 2 minutes it checks GitHub, and if `main` has a new commit
(or `.env` was edited, or the site isn't running) it rebuilds and restarts. **Push to `main` =
live within ~2 minutes.** No SSH keys or GitHub secrets needed (the repo is public; all secrets
live only in the droplet's `.env`). See what it did: `journalctl -u smash-clips-update -n 50`.

### Storage (Spaces)
1. In DigitalOcean: **Spaces Object Storage → Create**, region **NYC3**, a unique bucket name,
   CDN off, **restrict file listing** (private).
2. **Spaces Object Storage → Access Keys**: create two keys limited to that bucket, Read/Write:
   one for the server, one for your PC (`uploader/uploader.env`).

### Droplet
Created with: Ubuntu 24.04, `s-1vcpu-1gb`, NYC3, project `smash-clips`, a cloud firewall
(inbound 22/80/443 only), and `deploy/cloud-init.sh` as user data. That script turns off SSH
password logins, clones this repo to `/opt/smash-clips` and runs `deploy/install.sh` (swap,
Docker, `.env`, auto-update timer).

To finish setup, open the droplet in DigitalOcean → **Access → Launch Droplet Console**, then:
```bash
nano /opt/smash-clips/.env
```
Fill in `SITE_PASSWORD`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` (DOMAIN and SECRET_KEY
are already filled). Save with Ctrl+O, Enter, Ctrl+X. The site starts within 2 minutes at
`https://<ip-with-dashes>.sslip.io`.

### Using your own domain later
Point an A record at the droplet's IP, change `DOMAIN` in `.env`, and the next update restarts
Caddy with a certificate for the new name. Old sslip.io share links stop working.

## Testing locally
One command runs the whole site on your computer with fake storage and a test recording:
```bash
pip install -r dev/requirements.txt
```
```bash
python dev/run_local.py
```
Then open http://localhost:8000 (password `test`, admin password `admin`). See
[CONTRIBUTING.md](CONTRIBUTING.md) for details and how to submit changes.

## Phase 2 plan

1. **OBS chapter markers → jump buttons.** *Already working:* the uploader reads chapters with
   ffprobe into `session.json` → `markers`, and the viewer shows them as buttons. Use OBS's
   "Add Chapter Marker" hotkey (Hybrid MP4 only; MKV has no OBS chapter support).
2. **Discord bot `!clip`.** A small `bot/` service (discord.py) in docker-compose. On `!clip`
   it needs "time since the recording started". Best source: **OBS WebSocket** (built into OBS 28+):
   on your PC, a tiny helper listens to the bot (or the bot calls OBS directly through a tunnel)
   and asks OBS for `GetRecordStatus` → `outputDuration`. Simpler alternative: the bot logs
   the wall-clock time of each `!clip`, and the uploader turns those into offsets using the
   recording's start time (from the OBS file name `2026-11-28 20-01-12`). The second needs no
   connection to your PC, so start with that. Markers are merged into `session.json` →
   `markers` with label `!clip by <name>`, so they show up as buttons with no viewer changes.
3. **Auto-split games on "GAME!".** In the uploader (your PC, fast): sample the preview at ~4 fps,
   grayscale, downscale, OpenCV `matchTemplate` against a cropped "GAME!" image; a match above
   a threshold (with a ~20 s cooldown) = end of a game. Saved as markers
   `Game 1 end`, `Game 2 end`…, plus `games: [{start, end}]` in `session.json`, so the viewer
   can offer "clip whole game" (In/Out preset). Template images go in `uploader/templates/`.
   Needs a few real screenshots to tune the threshold.
4. Nice-to-haves: per-track audio in the preview (separate audio files toggled with Web Audio),
   webcam corner/size picker per clip, deleting old originals after N days (bucket lifecycle
   rule) while keeping previews and clips, and a Discord message when a clip is ready.
