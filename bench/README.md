# Reverie's benchmark

A release check that runs on its own. Instead of recording a game by hand
after every change, one command has Reverie record a scene the benchmark
draws itself, then measures what came out: picture quality against the
exact frames that were on screen, smoothness, sound sync, whether clips
start and end where they should, and what recording costs.

```
node bench/bench.cjs run
```

That measures the Reverie that is running, compares it with the stored
baseline for this PC (`bench/baselines/<pc name>.json`) and writes a report.
It takes about 90 seconds of screen time, then about two minutes of
scoring in the background. To measure a build that isn't installed:

```
node bench/bench.cjs run --reverie target\release\reverie.exe --label my-change
```

The exit code is 0 when nothing got worse, 1 for a regression or a broken
hard limit, 2 when the run can't be trusted or was not compared (there is
no baseline yet, or it doesn't match), 3 when the benchmark declined to
start, 4 when Reverie (or Instant Replay) could not be put back or is no
longer running. 4 outranks the others, and the last line printed says what
to start by hand.

No command holds the screen for longer than one pass, about 90 seconds.

## What you need

- The Windows PC Reverie ships for: an NVIDIA GPU and a 2560x1440 display at
  240 Hz as the main display.
- Node 20 or newer, and `ffmpeg` and `ffprobe` on PATH, built with libvmaf
  (and libsvtav1 for the self-test). The full builds from gyan.dev have both.
- Nothing else. The program that draws the scene is a few C# files in
  `source/`, compiled on first use with the compiler that is part of
  Windows.

## What a run does to the PC

- It **takes over the main display** with a full-screen moving scene, twice:
  28 seconds with nothing recording, then 46 seconds with Reverie recording
  (31 seconds, once, with `--replay-only`).
  It plays a **quiet click once a second** on the default sound output; that
  click is how sound-to-picture delay is measured. Press Q or Esc to stop
  it; the benchmark then stops and puts everything back.
- It **closes the Reverie that is running** and starts it again afterwards,
  outside the session the benchmark was started from, so it keeps running
  when that session closes ("Handing Reverie back" below). It checks that
  Reverie is running after 2 and 5 seconds and once more when the scoring
  is done. If it isn't, the run ends with `NOT PUT BACK` and exit code 4.
  That Reverie's unsaved replay buffer is lost; clips already saved are not
  touched. It refuses to start while Reverie is recording.
- It **refuses to start while glean is running** (Reverie's name before
  0.5.0): glean holds the lock Reverie takes, so the Reverie under test
  would not start. Quit glean first.
- The Reverie being measured runs on **settings and files of its own**
  inside the result folder (AV1, 120 fps, 150 Mbps, 20 s replay on the SSD),
  so your settings, log and clips folder are never read or changed. This
  works by starting Reverie with `APPDATA` and `LOCALAPPDATA` pointing at the
  result folder; Reverie itself has no benchmark mode.
- If **NVIDIA Instant Replay** is on, the benchmark stops, because a second
  recorder would be measured along with Reverie. `--pause-nvidia` switches it
  off for the run and back on afterwards.
- It **won't start while the PC is in use**: keyboard or mouse input in the
  last two minutes, a full-screen window in front, or anything else using
  the GPU. `--force` overrides that.
- It **stops if another program starts encoding video** on the GPU during a
  run (an ffmpeg job, another recorder, Reverie's own hardware tests), and
  names the program. Two encoders share one chip, so the numbers would not
  be the recorder's own.

### Handing Reverie back

On 16 December 2026 a run started the owner's Reverie again, and it died
nine minutes later when the coding agent's session that had started the run
was closed. Most likely Windows ended it along with everything else that
session had started (its job object); this was not proven.

So the benchmark asks Windows' management service (WMI,
`Win32_Process.Create`) to start it. Reverie is then that service's child,
in no job of the caller's, even one that forbids breaking away. It starts
in its own folder with your account's own environment, as from the Start
menu. The other ways were worse:

- a start that breaks away from the job is refused when the job forbids it;
- `explorer.exe <path>` doesn't return a process id or an error;
- a scheduled task runs below normal priority and is stopped after 72 hours
  unless told otherwise, and has to be cleaned up.

The Reverie under test is still started the ordinary way: it needs an
environment of its own, and it should end with the session.

**What this can't cover:** a benchmark that is ended outright in the middle
of a run, for example because its session is closed then, can't start
anything. Reverie stays off until you start it. Ctrl+C and Ctrl+Break do
hand the PC back first. Closing the console window may not: Windows gives
the benchmark about ten seconds, which can be too short. So leave the session
open until the line `started ... again` appears.

To check it on the PC, with Reverie running and the PC otherwise free:

1. In a coding agent's session on the PC, have the agent run
   `node bench/bench.cjs run --replay-only --force --label handback`.
   It takes about 45 seconds of screen time, then the scoring.
2. Wait for it to finish. The log must say `started <path> again (process
   <number>); it is running`, there must be no `NOT PUT BACK`, and the exit
   code must not be 4.
3. Check that the Reverie icon is in the notification area, that the overlay
   opens, and that your own settings and clips are there.
4. Close the agent's session completely (quit the app or close the terminal,
   not only the tab).
5. Wait a minute, then run this in a new PowerShell window. It must list the
   process number from step 2:
   `Get-CimInstance Win32_Process -Filter "Name='reverie.exe'" | Select-Object ProcessId, SessionId, ExecutablePath`
6. Save a clip with the hotkey and check that it plays.

### It is light on the GPU, on purpose

The scene comes with a fixed amount of extra GPU work per frame, so that
recording is measured on a card that is clocked up as it is in a game. On
the RTX 5090 that is about 36% GPU and 246 W.

An earlier version also had a scenario that saturated the GPU. On
2026-12-12 it took this PC's RTX 5090 offline two seconds after the card
passed 500 W, and the PC had to be restarted. That scenario is gone, and
two limits in `lib/run.cjs` keep it gone:

- `MAX_LOAD`: no run may ask for more GPU work than a level that has run
  cleanly here (36% GPU, 246 W), which is the level the benchmark uses;
- `POWER_LIMIT_W`: every run is stopped the moment the card draws 320 W.

So the benchmark does not answer "what does recording cost a game with no
GPU headroom". It answers what recording costs a game that has some.

## What it measures

A pass runs one scenario twice: once with nothing recording, for the cost
baseline, then with the recorder.

| Scenario | The source | What it shows |
|---|---|---|
| `pace240` | 240 new frames a second, locked to the display | The usual case: a game at the display's refresh rate, recorded at 120 fps. Saves a replay, then starts and stops a 12 s recording. |
| `pace120` | 120 new frames a second on the 240 Hz display | A source at exactly the recording's rate, where any pacing error shows as a repeated or skipped frame. A pass of its own: `--suite pace120`. No start/stop recording. |

Every metric is named `<scenario>.<group>.<name>`, for example
`pace240.quality.vmaf`. The groups:

| Group | Measured from | Metrics |
|---|---|---|
| `quality` | The saved replay against the exact frames that were on screen, over one whole loop of the scene | VMAF (mean, worst 5%, worst frame), PSNR, SSIM, and PSNR/SSIM of four regions: fine detail, a dark area, film-grain noise, static text. Bit rate of the clip and of its busiest second. |
| `easy`, `hard` | The same, for each stretch of the scene on its own | VMAF (mean, worst 5%), PSNR, SSIM, PSNR of the fine detail and of the dark area, and the bit rate spent there. |
| `smooth` | The frame number drawn into every frame | Unique frames a second, repeated frames, share of frames on the expected step, longest held frame, cadence error, timestamp error against the moment each frame was shown, timestamp drift, frames out of order. |
| `sync` | The clicks in the saved sound against the frames they were played with | Sound-to-picture delay (mean, spread, at the last click, drift). Positive means the sound is late. |
| `replay` | The saved replay as a file | Decodes without errors, length, how much of the newest footage is missing at the end, sound end against picture end. |
| `recording` | A recording started and stopped at known frames | Decodes, first frame after the start command, footage missing before the stop command, length error, delay, unique frames. |
| `cost` | 20 s with only the replay buffer running | GPU use, power and video memory over recording off, NVENC use, system CPU and the RAM left to programs against recording off, the recorder's CPU, RAM, video memory and share of the GPU's 3D and encode engines, the desktop compositor's CPU, 3D engine and video memory against recording off, the source's own frame rate, 1% low and late frames against recording off, the seconds in which the source missed its rate, and how many encoder sessions were open. |
| `health` | Reverie's own log | Errors and warnings (a pipeline restart is an error, a lost audio capture a warning). Reverie's own counters (tick skips, late ticks) are written once a minute, so they appear only in a log that covers a minute or more, which a pass does not. Frames thrown away a second in the saved replay, and from them the share of it with two capture buffers free (not judged). |
| `off` | The run with nothing recording | For reference; never judged. |

`lib/metrics.cjs` lists every metric with its unit, which direction is
better, and its limits.

**Where the added cost goes.** Three readings say which program a cost
belongs to. They were added after the comparison with NVIDIA of 16 December
2026, so older results don't have them.

- **Every process's CPU.** The sampler writes every process's CPU time
  every 2 s to `processes.csv` in the run folder, with interrupt and DPC
  time as `(interrupts)` and `(DPCs)`. Below each scenario, the report lists
  the processes whose CPU moved by 0.005 cores or more against recording
  off, in cores (on a PC with 16 threads, 0.16 cores is one point of system
  CPU), grouped by process name. `result.json` has the same list as
  `processesOverOff`. When system CPU jumps in one pass, look here first. A
  process that starts and exits between two readings is missed, and the
  list is left out when the readings cover too little of the window.
- **Each process's own video memory.** `recorderGpuDedicatedMiB` and
  `dwmGpuDedicatedMiB` come from Windows' per-process counter (GPU Process
  Memory, Dedicated Usage). The card's total, `gpuMemoryMiB`, counts every
  program: on the owner's PC it moved by 150 MiB between passes with other
  programs. The compositor's figure includes the capture buffers it shares
  with Reverie, which Reverie's own figure counts too, so don't add the two.
- **Two capture buffers free.** Reverie keeps one capture buffer free
  instead of two when the game runs well over the recording's rate
  (`src/thrift.rs`), and goes back to two when that makes the frames it
  takes uneven. `health.twoBuffersPct` is the share of the saved replay with
  two free. It is worked out from the frames Reverie threw away
  (`health.thrownPerSecond`): with two free, every frame shown beyond the
  recording's rate, up to one a recorded frame, so 120 a second in the
  standard scene; with one, about 4. It assumes the display showed every
  frame of the source. There is no share for Reverie before 0.5.1, which
  had no one-buffer mode, or when the source is not well over the
  recording's rate. In 13 passes on
  the owner's PC (RTX 5090, 16 December 2026) the share went from 0 to 83%.
  At 0% the compositor's 3D engine added 1.11 points over recording off, at
  100% 2.17, and GPU power 16.4 W against 22.4 W (fitted lines). So read GPU
  use, power and the compositor's cost beside this share.

**Read PSNR and SSIM, not VMAF, on this scene.** VMAF stays within a point
or two of its ceiling here whatever the encoder does: fast motion hides
loss from it, so the hard stretch reads 100 even where PSNR shows eight
decibels lost, and the easy stretch tops out near 98.6. It is still
reported, and a real collapse would move it, but PSNR and SSIM, whole-frame,
per stretch and per region, are the numbers that tell two builds or two
settings apart.

The original scores always use a BT.709 reference. The report also shows
how much red, green and blue contributed to the recorded brightness on
up to five frames. If those weights show BT.601, `psnrYMatched` and the
region scores ending in `PsnrYMatched` use a BT.601 reference. An unclear
fit gets no extra matrix score. A wrong label can shift colors on playback.
Baselines carry these warnings forward.

If static text drops below 35 dB and stays at least 6 dB worse than the
rest of the picture for 50 ms, the report lists the covered frames by
clip time. The pass's cost and motion still count, but it can't enter a
baseline. Compare `psnrYNoCorner`
(or `psnrYMatchedNoCorner` for BT.601) across runs. These scores leave
out the same top right corner on every frame, keeping both stretches
intact. Older results still compare on the scores they have.

### How the pieces work

- **The scene** (`lib/scene.cjs`) is generated from integer arithmetic, so
  it is the same bytes on any machine; its SHA-256 is pinned in the code and
  checked on every load. It is a detailed map, a dark panel, film-grain
  noise, moving sprites and static text, composed from a few textures by
  copying rectangles. One loop is 16 s in two stretches:
  - **easy**, 8 s: the map drifts a few pixels a second, the sprites amble,
    the grain stands still. Like standing still in a game.
  - **hard**, 8 s: the map sweeps at up to 3200 pixels a second, the sprites
    race, the grain is new every frame and two areas show a different patch
    of noise every frame, which an encoder can't predict from the frame
    before. Like a fight full of particle effects.

  Hard means hard to encode. For the GPU every frame is the same dozen
  copies in either stretch, so the load on the card does not change.
- **The source** (`source/Play.cs`) draws it full screen with exact
  GPU copies (no scaling, no blending), so what is on screen is bit for bit
  what the analysis rebuilds as the reference. It writes down the moment
  every frame was shown and sends Reverie its tray commands (save, start and
  stop recording) at fixed frames.
- **The top 48 rows** of every frame carry its number, the scene frame it
  shows and the sound clock, as black and white blocks with a checksum. The
  analysis reads them back from the recording, which is how it knows, for
  every recorded frame, which source frame it is and when it was shown.
- **The recorder** under test sits behind one small interface
  (`lib/recorders.cjs`): Reverie, NVIDIA Instant Replay, or nothing. The run
  itself (`lib/run.cjs`) is the same path for all three. Reverie's log is the
  only way to know what Reverie did; every pattern read from it is in
  `lib/reverielog.cjs`.
- **Scoring** (`lib/analyze.cjs`, `measure.cjs`, `quality.cjs`) needs only
  the run folder, not the GPU. It runs after the PC has been handed back.

## Verdicts, baselines and noise

A baseline is one or more passes of one build: for every metric, the median
and how far the passes disagreed. A later run is judged against it:

- **tolerance** = the largest of the metric's floor (the smallest change
  worth caring about), 3 standard deviations of the baseline passes, and
  the whole range the baseline passes covered;
- a metric that moved the wrong way by more than its tolerance is a
  **regression**; the right way, an **improvement**; a metric with no
  better direction (sound delay, say) that moved either way is **changed**;
- **hard limits** hold whatever the baseline says: every clip that was
  asked for must exist and decode, sound must stay within 80 ms of picture,
  a replay may miss at most 500 ms at its end, a recording 250 ms at its
  start and 400 ms at its end, no frame out of order, no error in Reverie's
  log (a pipeline restart is one), exactly one encoder session open, and the source
  off its frame rate in at most 3 of the 20 measured seconds.

What the recorder did wrong fails the pass (**FAIL**, exit code 1): a clip
it never saved, a file that won't decode, a source it slowed down. What the
PC did wrong makes the pass **NOT USABLE** (exit code 2), and nothing is
judged: the scene lost the foreground, or it missed its frame rate with
nothing recording. The clips of a pass that failed a hard limit or can't
be trusted are kept, as the evidence.

After a release, or a change that is meant to move the numbers, take a new
baseline and commit it. A baseline is built from passes already run, so
run three, one command each, whenever the PC is free:

```
node bench/bench.cjs run --no-compare --label baseline-1
node bench/bench.cjs run --no-compare --label baseline-2
node bench/bench.cjs run --no-compare --label baseline-3
node bench/bench.cjs baseline --from bench\results\<pass 1> bench\results\<pass 2> bench\results\<pass 3>
```

That writes `bench/baselines/<pc name>.json` and, beside it, a noise table
(`<pc name>.noise.md`). With fewer than three passes the noise is not
measured yet and tolerances are mostly the floors, which the table says. A
baseline is tied to the PC, the display, the recorder settings, the scene
and the GPU load; a run that differs in any of them is reported as not
comparable rather than judged.

### Measured noise

Three passes of glean 0.4.3 on Dolores-2 (RTX 5090, driver 621.47), one
after another on 2026-12-13, are the baseline in
`bench/baselines/dolores-2.json`. Every metric's spread is in
`bench/baselines/dolores-2.noise.md`. In short:

| | Median | Lowest to highest of the three | A later run is flagged beyond |
|---|---:|---:|---:|
| PSNR, whole replay | 34.71 dB | 34.69 to 34.74 | 0.25 dB |
| PSNR, easy stretch | 50.10 dB | 49.94 to 50.27 | 0.48 dB |
| PSNR, hard stretch | 31.76 dB | 31.75 to 31.80 | 0.30 dB |
| Bit rate, easy / hard stretch | 148.5 / 149.3 Mbps | 147.4 to 149.9 | 6 Mbps |
| Busiest second | 159.9 Mbps | 156.5 to 164.2 | 11.5 Mbps |
| GPU use over recording off | 6.85 points | 6.70 to 6.93 | 1.5 points |
| GPU power over recording off | 19.8 W | 19.4 to 20.2 | 6 W |
| NVENC use | 8.05 % | 8.00 to 8.21 | 1.5 points |
| Source frame rate lost to recording | 0 % | 0 to 0 | 1 point |
| Source 1% low lost to recording | 3.18 % | 3.11 to 3.66 | 2.5 points |
| Sound against picture | -12.1 ms | -13.6 to -10.0 | 5.5 ms |
| Unique frames a second, replay | 118.4 | 113.6 to 119.3 | 9.1 |
| Repeated frames, replay | 1.33 % | 0.53 to 5.25 | 7.6 points |

Quality and cost repeat closely: a change of a quarter of a decibel or a
point and a half of GPU is visible. **Smoothness does not repeat**, and
that is glean 0.4.3, not the measuring: the three replays held 13, 33 and
130 repeated frames out of about 2,475. Reverie's log shows why. Recording a
source locked to 240 Hz at 120 fps, its capture clock drifts into step with
the frames' arrival, and it logs "ticks lined up with frame arrivals;
moving them half a frame" once, twice and three times in the three passes;
in the third it also logged "frame interval was skipping frames (variable
refresh?); taking every frame". So the smoothness tolerances are wide, and
a run is flagged for smoothness only when it is clearly worse than the worst of
these. A build that fixes the pacing should get a new baseline, which will
tighten them.

## Comparing recorder settings: flat against variable bit rate

The scene's two stretches exist for this. A recorder that spends bits by
need should use few in the easy stretch and many in the hard one; a flat
one spends about the same in both. Every pass reports, for the saved
replay:

- the bit rate **second by second**, each second marked easy, hard or mixed,
  and the **busiest second** anywhere in the clip (`quality.peakSecondMbps`),
  which is the number to hold against a ceiling;
- the bit rate and the quality **of each stretch** (`easy.*`, `hard.*`).

Any setting in reverie.toml can be set for the Reverie under test:

```
node bench/bench.cjs run --reverie <reverie.exe> --replay-only --label flat-150
node bench/bench.cjs run --reverie <reverie.exe> --replay-only --label flat-300 --bitrate 300
node bench/bench.cjs run --reverie <reverie.exe> --replay-only --label quality-25 --bitrate 300 --set video.rate_control=quality --set video.quality=25
node bench/bench.cjs table bench\results\<flat-150> bench\results\<flat-300> bench\results\<quality-25>
```

- `--bitrate` and `--set <table>.<key>=<value>` go into the settings file
  the Reverie under test starts on, and into the result, so two results on
  different settings are never judged against each other.
- `--bitrate` is written as `video.bitrate_mbps`, the key every release up
  to 0.4.6 reads. Later builds read it as a fixed maximum, except 120, the
  old default, which they read as Auto (`video.max_mbps` unset): the run
  then stops because the encoder's maximum isn't the one asked for. To run
  such a build at a fixed 120, pass `--bitrate 120 --set video.max_mbps=120`.
- `--replay-only` is the short pass: no recording-off run and no start/stop
  recording, about 45 seconds on screen. It has no cost-over-off numbers.
  Check each pass says it is usable: Windows sometimes refuses the scene
  the foreground (see the limits at the end).
- A run on settings of its own is measured and not compared with the
  baseline (give `--baseline <file>` to compare it with one of its own).
- `table` prints the runs side by side with their second-by-second bit
  rates.
- If the Reverie under test does not know a setting, the run **stops** and
  quotes Reverie's own complaint. Reverie would otherwise set the file aside
  and record on its defaults, and the result would describe the wrong
  thing. The run also stops if Reverie's log shows a different frame rate,
  bit rate or codec than was asked for.

What the scene shows, from the GPU's AV1 encoder driven through ffmpeg with
settings like Reverie's (not Reverie itself, and not a live run; one loop of
the scene, 2026-12-12):

| Encoder setting | Easy: Mbps | Easy: PSNR | Hard: Mbps | Hard: PSNR | Busiest second |
|---|---:|---:|---:|---:|---:|
| 150 Mbps flat | 140 | 51.6 dB | 151 | 35.7 dB | 157 Mbps |
| 300 Mbps flat | 161 | 52.6 dB | 302 | 43.5 dB | 311 Mbps |
| 150 Mbps average under a 300 ceiling | 108 | 50.3 dB | 203 | 38.3 dB | 310 Mbps |
| Constant quality 20 under a 300 ceiling | 78 | 49.2 dB | 223 | 39.8 dB | 242 Mbps |
| Constant quality 30, no ceiling | 28 | 42.4 dB | 40 | 29.9 dB | 42 Mbps |

So the hard stretch is starved at 150 Mbps and the easy one is not, which
is the difference the comparison needs to show.

## What runs in CI and what needs the GPU

| | Where | What it covers |
|---|---|---|
| `node bench/bench.cjs selftest --pipeline` | CI (`.github/workflows/checks.yml`) and any PC; no GPU | The measuring itself, and Reverie's replay ring and MP4 writers. |
| `node bench/bench.cjs run` | The PC with the NVIDIA GPU and the 240 Hz display | Everything real: capture, pacing, NVENC quality, sound sync, cost. |

The self-test encodes the scene in software (libsvtav1 and AAC) into clips
with known contents and requires the analysis to report them exactly: a
clean clip measures clean, one repeated and one skipped frame are counted
as one and one, 80 ms of sound delay is measured as 80 ms, a blurrier
encode scores lower in every quality metric and is flagged as a
regression, and a clip that was never saved fails the pass. It also checks
a BT.601 clip labeled BT.709 and a box covering the text for 36 frames.

It checks the hand-back too (`lib/selftest-handback.cjs`): a Reverie that
doesn't stay up, or that stops during the scoring, is reported. On Windows,
so in CI, it also starts a stand-in for Reverie from inside a job object that
forbids breaking away, closes the job, and requires the stand-in to be still
running while an ordinary child has been ended. With
`--pipeline` the clean stream then goes through Reverie's own
replay ring and both MP4 writers (`tests/bench_pipeline.rs`), and the files
they write are held to the same checks: every frame present and in order,
timestamps exact, sound in step, nothing missing at the start, the picture
untouched.

CI can't cover capture, NVENC or cost: GitHub's Windows runners have no
NVIDIA GPU and no real display. Those need the run on the PC.

## Comparing with NVIDIA Instant Replay

```
node bench/bench.cjs run --recorder nvidia --no-compare --label nvidia
```

runs the same scenario with Instant Replay as the recorder, driven through
the NVIDIA app's own local agent. Its replay length and quality are
whatever the NVIDIA app is set to, so set them to match first: a replay
longer than 20 s reaches back before the scene started. Start and stop
recordings are not exercised, and its clip is taken from your Videos
folder into the result folder (`--nvidia-folder` if yours is elsewhere).
Compare the two `report.md` files side by side; a baseline is per recorder.

Instant Replay's work is done by NVIDIA's own processes, not one the
benchmark starts. Once it is encoding, the NVIDIA process that alone holds
its encoder session across two looks a second apart (an `nvcontainer.exe` that runs as SYSTEM, on the NVIDIA app of
December 2026) is sampled as the recorder, so the recorder rows have
numbers for NVIDIA too; `run.json` names the process. If another process
holds the encoder when the scene ends, those rows are left out of the
result, and a comparison with an NVIDIA baseline doesn't require them. Windows doesn't let
an ordinary account open a SYSTEM process, so its CPU time is read from the
"Process V2" performance counters instead. The overlay and the desktop
compositor do part of the work for both recorders (the compositor, `dwm`,
is sampled in every run, and reported against recording off), so compare
the system-wide rows between recorders, not the recorder rows alone.

The NVIDIA app's overlay has to be on (Settings > Features in the NVIDIA
app); the run stops before it changes anything if it is not. With the
overlay on, the NVIDIA app shows a "Press Alt+P" notice over the top right
of the scene for the first seconds of every run. Instant Replay leaves the
notice out of its own clip, but Reverie records the screen as it is, so a
Reverie pass run with the overlay on scores lower on the static text and the
hard stretch than one run with it off. Compare Reverie's quality from passes
with the overlay off, or with that notice turned off in the NVIDIA app.

Switching the overlay on or off can leave the PC busier for a while. In
the comparison of 16 December 2026, the three Reverie passes that started
about 40 s after the overlay was switched off had the highest added system CPU of
their settings (up to 7.95 points, against a median of 1.6). That fits 3 of
3 but was not tested directly. So a pass that finds the overlay on where
the last pass found it off, or off where it was on, waits 3 minutes before
it starts; the benchmark can't tell when it was switched, so the wait
counts from the moment the pass finds the change. At its end the pass
asks again, and waits again if the overlay is not as it was when the wait
began (switched and switched back within one wait goes unseen). The pass checks that the PC is free after
the wait. It keeps the state in `bench/results/.nvidia-overlay.json`.
The first pass after that file is deleted can't tell, so switch the overlay
a few minutes before it. To spend less time waiting, run all the passes for
one recorder, then switch the overlay once, rather than alternating.

## Other commands

```
node bench/bench.cjs run --suite pace120     # the 120 fps source, about 60 seconds on screen
node bench/bench.cjs compare <result folder> # judge a saved result again
node bench/bench.cjs analyze <pass folder>   # score a pass again (needs --keep-clips)
node bench/bench.cjs table <result folders>  # results side by side
```

Results go to `bench/results/<time>-<label>/` (not committed): `report.md`
to read, `result.json` with every number and per-clip details,
`verdict.json` with the judgement, and one folder per run with what the
source logged, the resource samples and Reverie's log. Clips are deleted
after scoring unless `--keep-clips` is given or the pass couldn't be
trusted. Kept clips have the microphone on their second sound track.

## Limits worth knowing

- Live runs so far are the standard suite, with glean 0.4.3, 0.4.5,
  builds of main after it and Reverie 0.5.2; `--recorder nvidia`, including
  its process sampling, against the NVIDIA app of December 2026; and
  `--set` with rate-control and sound settings (`video.rate_control=peak`,
  `audio.clip_tracks=one`) on 0.5.2. `--suite pace120` has also run live.
  Something not in this list is checked only offline: expect its first run
  to need a look.
- **The baseline was taken before the rename** and names its recorder
  `glean`, which the comparison reads as `reverie`. The scene still says
  "GLEAN BENCH": it is pinned by its hash, and a new picture would not
  compare with the baseline.
- **The baseline is of glean 0.4.3, which holds a flat bit rate.** Reverie
  after 0.4.3 picks its bit rate by quality unless its settings say
  otherwise, and the benchmark's settings don't say, so that the default
  is what gets measured. The first pass of such a build is still compared
  with the 0.4.3 baseline, and will differ from it in the easy stretch by
  design (fewer bits, and a lower score for them). Read that pass for
  what changed, then take a new baseline from the new build. Each run's
  log names the mode that ran, on its `recorder:` line; a build whose
  encoder refuses the mode in its settings stops the run.
- **Windows can refuse the scene the foreground**, and such a pass is
  "not usable": the scene is on top and uncovered, but it is not the
  foreground window, and a window that isn't may reach the screen by
  another path than a game's does. On 2026-12-13 this happened to nine of
  ten `--replay-only` passes started from one session, and to none of
  nine started from another the same night, two of those with the same
  build of Reverie.
  Windows decides by which program asks and by how recently the PC was
  used (within 200 seconds, by default, it tends to refuse). The scene now
  asks in the way Windows honours more often (`source/Foreground.cs`), and
  asks again during its first three seconds. That has been checked not to
  disturb a pass that was going to work; it has not been seen to rescue
  one that wasn't, because the refusal could not be reproduced on demand.
  When it does happen, the log and the report name the window that kept
  the foreground. Whether the numbers of such a pass can still be trusted
  has not been tested, so it is thrown out.

- The benchmark records the desktop compositor's view of a full-screen
  window, as Reverie does for a borderless game. It does not reproduce a
  game's CPU load, its own audio mix, or anti-cheat.
- Cost numbers depend on the GPU load in `lib/run.cjs`, chosen on this PC.
  On a different GPU, choose a load that sits near a third of the card and
  take a new baseline.
- One GPU, one encoder: two things recording or encoding at once measure
  each other. That includes another checkout running Reverie's hardware
  tests (`cargo test hardware_`). The benchmark stops and names the
  program, but it is quicker not to start them together.
- Sound delay includes the sound device's own output delay, which the
  source reports but does not remove. It is constant on one PC, so the
  number is comparable from run to run rather than exact.
