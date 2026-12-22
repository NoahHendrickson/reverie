'use strict';
// The live part: shows the scene full screen, runs a recorder against it
// and collects what analyze.cjs scores. Needs the real GPU and display.
//
// One pass over a suite, per scenario:
//   1. recording off: the source alone, for the cost baseline;
//   2. the recorder: the same source while it records.
// The recorder under test runs with its own settings and files (see
// recorders.cjs), so the owner's settings, log and clips are untouched.
// A Reverie that was already running is closed for the pass and started
// again afterwards.

const { execFile, execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scene = require('./scene.cjs');
const source = require('./source.cjs');
const nvidia = require('./nvidia.cjs');
const clip = require('./clip.cjs');
const measure = require('./measure.cjs');
const recorders = require('./recorders.cjs');
const { Refusal } = require('./refusal.cjs');
const { toolVersion, round, sleep, waitFor, alive } = require('./tools.cjs');

const BENCH = path.resolve(__dirname, '..');

// GPU work per frame, in iterations of the load shader per pixel. It keeps
// the card clocked up, like a game with headroom, so that what recording
// adds is measured at a realistic clock and not on an idle card. On the
// RTX 5090 this is about 36% GPU and 246 W at 240 fps.
// Changing it changes every cost number: results only compare with
// baselines taken at the same load.
const LOADS = { steady: 2500 };

// The benchmark is deliberately light on the GPU. On 2026-12-12 a load of
// 10000 took this PC's RTX 5090 offline two seconds after it passed
// 500 W, and the PC had to be restarted. The load used here has run
// cleanly. So no run may ask for more than `MAX_LOAD`, and every run is
// stopped the moment the card draws `POWER_LIMIT_W`.
const MAX_LOAD = 2500;
const POWER_LIMIT_W = 320;

// What the source does in each scenario.
//   sync          refreshes per present
//   step          scene frames per present
//   expectFps     the rate a healthy source holds
//   expectedStep  presents one recorded frame should advance
const SCENARIOS = {
    pace240: {
        name: 'pace240', title: '240 Hz source locked to the display', sync: 1, step: 1, timebase: 'present',
        load: LOADS.steady, expectFps: 240, expectedStep: 2, record: true, save: true,
    },
    pace120: {
        name: 'pace120', title: '120 fps source on the 240 Hz display', sync: 2, step: 2, timebase: 'present',
        load: LOADS.steady, expectFps: 120, expectedStep: 1, record: false, save: true,
    },
};
// A suite is one scenario, so that no pass holds the screen for longer
// than about 90 seconds.
const SUITES = { standard: ['pace240'], pace120: ['pace120'] };

// A run is kept short. The cost window and the saved replay cover the same
// seconds: the replay is saved just after the window closes.
const WARMUP = 6; // seconds of source before anything is measured
const COST = 20; // seconds of resource sampling
const RECORDING = 12; // seconds of the start/stop recording

// When each event fires, in seconds after the source starts, and the tray
// command (if any) the source sends the recorder with it.
function timeline(scenario, recorder, profile) {
    const marks = [{ at: WARMUP, name: 'cost-begin' }, { at: WARMUP + COST, name: 'cost-end' }];
    const mark = (at, name) => marks.push({ at, name, command: recorder.commands[name] || null });
    let t = WARMUP + COST + 1;
    if (!recorder.name) return { marks, seconds: t + 1 };
    if (scenario.save) {
        // The recorder started before the source did, so by now its whole
        // replay is footage of this run.
        if (profile.replaySeconds > t - 1) throw new Refusal(`A replay of ${profile.replaySeconds} s is longer than the ${t - 1} s the scene has run when it is saved`);
        mark(t, 'save');
        t += 3;
    }
    if (scenario.record && recorder.commands['record-start']) {
        mark(t, 'record-start');
        mark(t + RECORDING, 'record-stop');
        t += RECORDING + 3;
    }
    return { marks, seconds: t + 1 };
}

// ---- preparation -------------------------------------------------------------

// The desktop compositor of this session (dwm.exe), or null.
function compositorPid() {
    try {
        const rows = execFileSync('tasklist', ['/FI', 'IMAGENAME eq dwm.exe', '/FI', `SESSION eq ${sessionId()}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
        const match = /^"dwm\.exe","(\d+)"/im.exec(rows);
        return match ? Number(match[1]) : null;
    } catch {
        return null;
    }
}

function sessionId() {
    const rows = execFileSync('tasklist', ['/FI', `PID eq ${process.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    const cells = rows.trim().split('","');
    return Number(cells[3]);
}

function requireTools() {
    for (const tool of ['ffmpeg', 'ffprobe']) {
        if (!toolVersion(tool)) throw new Refusal(`${tool} is not on PATH`);
    }
    const filters = execFileSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8', windowsHide: true });
    if (!/\blibvmaf\b/.test(filters)) throw new Refusal('This ffmpeg was built without libvmaf');
}

function playerInfo(player) {
    return JSON.parse(execFileSync(player, ['info'], { encoding: 'utf8', windowsHide: true }));
}

// The window that is in front right now: { title, class, pid }, or null
// if it can't be found out. Asked without holding up the run.
function foregroundWindow(player) {
    return new Promise(resolve => {
        execFile(player, ['info'], { encoding: 'utf8', windowsHide: true }, (error, out) => {
            try {
                resolve(JSON.parse(out).foreground);
            } catch {
                resolve(null);
            }
        });
    });
}

// Everything a pass needs to know: the scene, the built source, the PC,
// the recorder under test and the settings it will run on.
function prepare(options) {
    requireTools();
    const cacheDir = path.join(BENCH, '.cache');
    const loaded = scene.load(cacheDir);
    const player = source.build(cacheDir);
    const info = playerInfo(player);
    const gpu = nvidia.card(options.gpu);
    return {
        cacheDir, player, sceneFile: loaded.file, sceneData: loaded.scene, gpuIndex: options.gpu,
        profile: recorders.profileWith(options.overrides),
        target: recorders.target(options.recorder, options.reverie),
        env: {
            machine: os.hostname(), os: `${os.type()} ${os.release()}`, cpu: os.cpus()[0].model.trim(), ramGiB: round(os.totalmem() / 2 ** 30, 1),
            gpu: gpu.name, driver: gpu.driver, display: info.display, ffmpeg: toolVersion('ffmpeg'), node: process.version,
        },
        tool: { sceneSha256: loaded.sha256, sourceSha256: source.sha256(), loads: LOADS, timing: { WARMUP, COST, RECORDING } },
    };
}

// The benchmark takes over the primary display and restarts the recorder,
// so it stops rather than do that under someone using the PC.
function assertFree(ctx, options) {
    if (options.force) return;
    const info = playerInfo(ctx.player);
    const front = info.foreground;
    if (info.idleSeconds < 120) {
        throw new Refusal(`The PC was used ${Math.round(info.idleSeconds)} s ago (foreground: "${front.title}"). ` +
            'The benchmark takes over the main display for a minute or two; run it when the PC is free, or pass --force.');
    }
    if (front.fullscreen && !/^(Progman|WorkerW|Shell_TrayWnd)$/.test(front.class)) {
        throw new Refusal(`A full-screen window is in front ("${front.title}"). Close it, or pass --force.`);
    }
    const busy = nvidia.utilization(ctx.gpuIndex);
    if (busy > 40) throw new Refusal(`The GPU is ${busy}% busy with something else. Close it, or pass --force.`);
}

// With the recorders closed, nothing else should be using the GPU: a game
// left running in the background would be measured as part of the cost.
async function assertQuiet(ctx, options) {
    if (options.force) return;
    let total = 0;
    for (let i = 0; i < 8; i++) {
        await sleep(500);
        total += nvidia.utilization(ctx.gpuIndex);
    }
    const busy = Math.round(total / 8);
    if (busy > 10) {
        throw new Refusal(`The GPU is ${busy}% busy with no recorder running, so something else is using it (a game in the background?). ` +
            'Close it for results that can be compared, or pass --force.');
    }
}

// ---- taking the PC over, and handing it back -----------------------------------

// Frees the display and the encoder. Adds to `undo` what to put back
// afterwards, which the caller does whether this succeeds or not.
async function takeOver(ctx, options, log, undo) {
    // Asked once, before anything is changed. With its overlay off the
    // NVIDIA app answers with an error that says so: Instant Replay can't
    // run then, so a run that is to record with it stops here. For another
    // recorder, an app that can't be asked has no Instant Replay to pause.
    let replayOn = false;
    try {
        replayOn = await nvidia.instantReplayEnabled();
    } catch (error) {
        if (options.recorder === 'nvidia') throw new Refusal(error.message);
    }
    // Only called with Instant Replay on. Putting it back is promised first:
    // the app can switch it off and still fail to answer.
    const pauseReplay = async () => {
        if (!options.pauseNvidia && options.recorder !== 'nvidia') {
            throw new Refusal('NVIDIA Instant Replay is on and would be measured along with the recorder. ' +
                'Turn it off, or pass --pause-nvidia to switch it off for the run and back on afterwards (its unsaved replay is discarded).');
        }
        log('switching NVIDIA Instant Replay off for the run');
        undo.push(async () => {
            await nvidia.setInstantReplay(true);
            log('switched NVIDIA Instant Replay back on');
        });
        await nvidia.setInstantReplay(false);
    };
    // Reverie's old version holds the lock a Reverie under test needs, and
    // is not closed and started again like the owner's Reverie.
    const gleans = recorders.runningGleans();
    if (gleans.length) throw new Refusal(`glean, Reverie's old version, is running (process ${gleans[0].pid}). Quit it and run again.`);
    const reveries = recorders.runningReveries();
    if (reveries.length && recorders.ownerRecording()) throw new Refusal('Reverie is recording right now. Stop the recording first.');
    for (const reverie of reveries) {
        if (!reverie.path) throw new Refusal(`A Reverie is running that this account can't start again afterwards (process ${reverie.pid}; running as administrator?). Close it and run again.`);
        log(`closing the running Reverie (process ${reverie.pid}); its unsaved replay buffer is discarded`);
        // Promised before it is closed: one that is slow to exit can still go
        // after `closeReverie` has given up on it.
        let closed = false;
        undo.push(async () => {
            if (!closed) await waitFor(() => !alive(reverie.pid), 10, 'Reverie to exit').catch(() => { });
            if (!closed && alive(reverie.pid)) {
                log(`Reverie (process ${reverie.pid}) never closed, so it was not started again`);
            } else {
                const pid = await recorders.startReverie(reverie.path);
                log(`started ${reverie.path} again (process ${pid}); it is running`);
            }
            ctx.handedBack = reverie.path;
        });
        await recorders.closeReverie(ctx.player, reverie.pid);
        closed = true;
    }
    const idle = async () => {
        for (let i = 0; i < 20; i++) {
            if (nvidia.encoderSessions(ctx.gpuIndex) === 0) return true;
            await sleep(250);
        }
        return false;
    };
    if (!(await idle())) {
        if (!replayOn) {
            const holders = await nvidia.encoderProcesses(ctx.gpuIndex);
            throw new Refusal(`Another program is using the video encoder${holders.length ? `: ${nvidia.describeProcesses(holders)}` : ''}. Close it and run again.`);
        }
        await pauseReplay();
        if (!(await idle())) throw new Refusal('A video encoder session stayed open after Instant Replay was switched off.');
    } else if (replayOn && options.recorder !== 'off') {
        // On, but not encoding: nothing it records is on screen yet. It can
        // start once the scene is up, and be measured along with the
        // recorder. As the recorder itself, it starts only from off:
        // switching on what is already on starts nothing.
        await pauseReplay();
    }
}

// NVIDIA's overlay, switched on or off, can leave the PC busier for a while.
// In the 0.5.2 comparison of 16 December 2026, the three Reverie passes
// that started about 40 s after it was switched off measured the highest added
// system CPU of their setups (up to 7.95 points against a median of 1.6).
// That fits 3 of 3 but was not tested directly, and the process was not
// named then. So a pass that finds the overlay on where the last pass found
// it off, or off where it was on, waits OVERLAY_SETTLE_S first. When it was
// switched isn't known, so the wait counts from now. At its end the overlay
// is asked again, and the wait repeats if it is not as it was. The state is kept in the results
// folder; with none kept yet, or an NVIDIA app that can't be asked, there
// is no wait. Resolves true when it waited.
const OVERLAY_FILE = path.join(BENCH, 'results', '.nvidia-overlay.json');
const OVERLAY_SETTLE_S = 180;

// True when the overlay is on, false when the NVIDIA app says it is off,
// null when that can't be told.
async function overlayOn() {
    try {
        await nvidia.instantReplayEnabled();
        return true;
    } catch (error) {
        return /not enabled or not running|overlay_not_available/.test(error.message) ? false : null;
    }
}

async function settleOverlay(log, file = OVERLAY_FILE, settleS = OVERLAY_SETTLE_S, ask = overlayOn) {
    let on = await ask();
    if (on === null) return false;
    let last = null;
    try {
        last = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { /* none kept yet, or unreadable: no wait */ }
    let was = last && typeof last.on === 'boolean' ? last.on : on;
    let waited = false;
    while (on !== was) {
        const when = waited ? 'during the wait' : 'since the last pass';
        log(`NVIDIA's overlay was switched ${on ? 'on' : 'off'} ${when}; waiting ${settleS} s for the PC to settle`);
        await sleep(settleS * 1000);
        waited = true;
        was = on;
        // If it can't be asked any more, what was seen last stands.
        const now = await ask();
        if (now !== null) on = now;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ on, at: new Date().toISOString() }) + '\n');
    return waited;
}

// Puts back what the run changed. What can't be put back is kept in
// `ctx.unrestored`, so that the run ends by saying so (`notPutBack`).
async function restore(ctx, undo, log) {
    for (const step of undo.reverse()) {
        try {
            await step();
        } catch (error) {
            log(`COULD NOT RESTORE: ${error.message}`);
            ctx.unrestored.push(error.message);
        }
    }
}

// What a run leaves switched off, a sentence each; empty when all is well.
// Asked at the very end, after the scoring, which takes minutes: a Reverie
// that was running when the PC was handed back must still be running.
function notPutBack(ctx) {
    const problems = [...ctx.unrestored];
    if (ctx.handedBack) {
        try {
            if (!recorders.runningReveries().length) problems.push(`Reverie is not running: ${ctx.handedBack} was running after the run and has stopped since. Start it by hand.`);
        } catch (error) {
            problems.push(`Could not check that Reverie is running: ${error.message}`);
        }
    }
    return problems;
}

// The exit code of a run that left something switched off. It outranks the
// verdict: whoever started the run has to act on it.
const NOT_PUT_BACK = 4;

// The recorder a run has started, so that an interrupted pass can stop it
// before the owner's Reverie is started again.
let running = null;

// Runs `body` with the display and the encoder taken over, and hands the
// PC back afterwards whatever happens.
//
// Ctrl+C, pressed once or more, stops the recorder under test and hands
// the PC back before the benchmark exits. So does Ctrl+Break. Closing the
// console window does too if it is done in time: Windows ends the benchmark
// about ten seconds later. One that is ended outright can't hand anything
// back. Pressed while the PC is being
// taken over, it waits for the step under way, so that a Reverie being
// closed is not left closed. The PC is handed back once, by whichever
// path gets there first: two would start the owner's Reverie twice.
async function session(ctx, options, log, body) {
    const undo = [];
    ctx.unrestored = []; // what could not be put back, a sentence each
    ctx.handedBack = null; // the owner's Reverie, once it runs again
    let handingBack = null;
    const handBack = () => (handingBack = handingBack || restore(ctx, undo, log));
    let takingOver = true;
    let interrupted = false;
    const interrupt = () => {
        if (interrupted) return;
        interrupted = true;
        log('interrupted: handing the PC back before exiting');
        if (takingOver) return;
        const stopped = running ? running.recorder.stop(running.runDir).catch(() => { }) : Promise.resolve();
        stopped.then(handBack).finally(() => {
            const problems = notPutBack(ctx);
            for (const problem of problems) log(`NOT PUT BACK: ${problem}`);
            process.exit(problems.length ? NOT_PUT_BACK : 130);
        });
    };
    const signals = ['SIGINT', 'SIGBREAK', 'SIGHUP'];
    for (const signal of signals) process.on(signal, interrupt);
    try {
        await takeOver(ctx, options, log, undo);
        takingOver = false;
        if (interrupted) throw new Refusal('Stopped: interrupted from the keyboard before anything was measured.');
        await assertQuiet(ctx, options);
        return await body();
    } finally {
        takingOver = false;
        await handBack();
        for (const signal of signals) process.removeListener(signal, interrupt);
    }
}

// ---- one run ------------------------------------------------------------------------

async function runOnce(ctx, scenario, kind, runDir, options, log) {
    if (!(scenario.load <= MAX_LOAD)) throw new Refusal(`A GPU load of ${scenario.load} is over the limit of ${MAX_LOAD} (see MAX_LOAD in bench/lib/run.cjs)`);
    fs.mkdirSync(runDir, { recursive: true });
    const recorder = recorders.create(kind, ctx, options);
    const { marks, seconds } = timeline(scenario, recorder, ctx.profile);
    let clips = {};
    let inFront = null;
    let gpu = null;
    let sampler = null;
    running = { recorder, runDir };
    try {
        await recorder.start(runDir, log);
        await sleep(recorder.settleMs);
        const args = ['play', '--scene', ctx.sceneFile, '--out', runDir, '--seconds', String(seconds), '--sync', String(scenario.sync),
            '--step', String(scenario.step), '--timebase', scenario.timebase, '--load', String(scenario.load), '--expect-hz', String(options.hz)];
        if (marks.some(mark => mark.command)) args.push('--tray-pid', String(recorder.pid));
        for (const mark of marks) args.push('--at', `${mark.at}:${mark.name}${mark.command ? `:${mark.command}` : ''}`);
        const sampleArgs = ['sample', '--out', path.join(runDir, 'samples.csv'), '--interval-ms', '500', '--seconds', String(seconds + 120),
            '--processes', path.join(runDir, 'processes.csv')];
        if (recorder.pid) sampleArgs.push('--pid', `${recorder.name}=${recorder.pid}`);
        // The desktop compositor, in every run, recording or not: both
        // recorders take the picture from it, so part of their cost can
        // land in its process rather than their own.
        const dwm = compositorPid();
        if (dwm) sampleArgs.push('--pid', `dwm=${dwm}`);

        // The card's counters arrive twice a second. Two things end the run
        // at once: a reading at the power limit, and another program
        // encoding video. That program shares the encoder with the
        // recorder and its work lands in every number. It can only be told
        // from the recorder when the recorder's process is known (or
        // nothing is recording).
        let player = null;
        let overPower = null;
        let intruders = null;
        let extra = 0;
        let looking = false;
        const canTell = recorder.sessions === 0 || recorder.pid !== null;
        gpu = nvidia.sample(path.join(runDir, 'nvidia.csv'), ctx.gpuIndex, row => {
            if (row.powerW >= POWER_LIMIT_W && overPower === null) {
                overPower = row.powerW;
                if (player) player.kill();
            }
            extra = row.sessions > recorder.sessions ? extra + 1 : 0;
            if (extra >= 2 && canTell && !looking && !intruders) {
                looking = true;
                nvidia.encoderProcesses(ctx.gpuIndex).then(holders => {
                    const others = holders.filter(holder => holder.pid !== recorder.pid);
                    if (others.length) {
                        intruders = others;
                        if (player) player.kill();
                    }
                }, () => { /* could not ask; the next reading asks again */ }).then(() => {
                    looking = false;
                    extra = 0;
                });
            }
        });
        sampler = spawn(ctx.player, sampleArgs, { windowsHide: true, stdio: 'ignore' });

        const save = marks.find(mark => mark.name === 'save');
        let asked = false;
        player = spawn(ctx.player, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let errors = '';
        player.stderr.on('data', chunk => { errors += chunk; });
        // The source prints a line a second: its clock, presents so far,
        // rate, whether it is the foreground window, whether it is uncovered.
        createInterface({ input: player.stdout }).on('line', line => {
            const [clock, , , foreground] = line.split(',');
            if (save && Number(clock) >= save.at) recorder.saveDue();
            // A source that isn't the foreground window makes the run
            // unusable. The first time in a second that is judged (the
            // source may still be taking its place before that), find
            // out which window is, so that the report can name it.
            if (foreground === '0' && Number(clock) > 3 && !asked) {
                asked = true;
                foregroundWindow(ctx.player).then(found => {
                    inFront = found;
                    if (found) log(`  the source is not the foreground window; "${found.title}" is (a ${found.class} window of process ${found.pid})`);
                });
            }
        });
        const code = await new Promise(resolve => player.on('close', resolve));
        if (overPower !== null) {
            throw new Refusal(`Stopped: the GPU drew ${overPower} W, at or over the benchmark's limit of ${POWER_LIMIT_W} W. Nothing else should be using the GPU during a run.`);
        }
        if (intruders) {
            throw new Refusal(`Stopped: another program started using the video encoder during the run: ${nvidia.describeProcesses(intruders)}. ` +
                'It shares the encoder with the recorder, so the numbers would not be the recorder\'s own. Run again when it has finished.');
        }
        if (code === 2) throw new Refusal('The source was closed from the keyboard, so the benchmark stopped.');
        if (code !== 0) throw new Error(`The source failed: ${errors.trim()}`);
        if (recorder.confirm) await recorder.confirm();
        clips = await recorder.collect(runDir, scenario);
    } finally {
        if (gpu) await gpu.stop();
        if (sampler) sampler.kill();
        await recorder.stop(runDir);
        running = null;
    }
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
        mode: recorder.kind, scenario, profile: ctx.profile, clips, inFront, recorder: recorder.name ? { name: recorder.name, version: recorder.version || null, records: Boolean(recorder.commands['record-start']), process: recorder.process || null } : null,
    }, null, 2));
    return runDir;
}

// A run whose source lost the foreground or its frame rate is not repeated:
// the pass is reported as it went, and the screen is not held longer.
async function run(ctx, scenario, kind, passDir, options, log) {
    const dir = path.join(passDir, `${scenario.name}-${kind}`);
    log(`${scenario.name}, ${kind === 'off' ? 'recording off' : kind}`);
    await runOnce(ctx, scenario, kind, dir, options, log);
    const health = measure.sourceHealth(clip.readPlayer(dir), scenario.expectFps);
    if (health.problems.length) log(`  not usable: ${health.problems.join('; ')}`);
    if (health.undelivered.length) log(`  the recorder's window refused the ${health.undelivered.join(', ')} command`);
    if (health.missedSeconds) log(`  the source missed ${scenario.expectFps} fps in ${health.missedSeconds} s`);
    return dir;
}

// The live half of a pass: the suite's scenario with recording off, then
// with the recorder. Leaves run folders and `pass.json` in `passDir`.
// A replay-only pass is the short one for comparing settings: no
// recording-off run and no start/stop recording, so no cost over off.
async function capture(ctx, passDir, options, log) {
    const started = Date.now();
    fs.mkdirSync(passDir, { recursive: true });
    const runs = {};
    for (const name of SUITES[options.suite]) {
        const scenario = options.replayOnly ? { ...SCENARIOS[name], record: false } : SCENARIOS[name];
        runs[name] = {};
        if (!options.replayOnly) runs[name].off = path.basename(await run(ctx, scenario, 'off', passDir, options, log));
        if (options.recorder !== 'off') runs[name].recorded = path.basename(await run(ctx, scenario, options.recorder, passDir, options, log));
    }
    fs.writeFileSync(path.join(passDir, 'pass.json'), JSON.stringify({
        schema: 1, label: options.label, startedAt: new Date(started).toISOString(), minutes: round((Date.now() - started) / 60000, 1),
        suite: options.suite, replayOnly: Boolean(options.replayOnly), env: ctx.env, tool: ctx.tool, profile: ctx.profile, target: ctx.target, runs,
    }, null, 2) + '\n');
}

module.exports = { prepare, assertFree, settleOverlay, session, notPutBack, NOT_PUT_BACK, capture, timeline, SCENARIOS, SUITES, LOADS, BENCH };
