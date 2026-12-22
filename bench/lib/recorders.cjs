'use strict';
// The recorders a run can measure, each behind the same few calls, so the
// runner (run.cjs) is one path whichever it has:
//
//   kind             'reverie', 'nvidia' or 'off'
//   name             prefix of its columns in the resource samples, or null
//                    when nothing records
//   sessions         video encoder sessions it holds while it runs
//   settleMs         how long it runs before the source starts
//   pid              its process, once started, when it has one to sample
//   commands         the tray command the source sends it at each timeline
//                    mark it can act on: save, record-start, record-stop
//   version          what it calls itself, once started
//   start(runDir, log)        starts it recording into its replay buffer
//   saveDue()                 the moment to save the replay has come, for
//                             a recorder the source can't command
//   collect(runDir, scenario) resolves with the clips it saved:
//                             { replay, recording }, either may be missing
//   stop(runDir)              stops it; safe to call whatever start() did
//
// Also here: Reverie as a program on the PC (which ones are running,
// closing one from its tray) and the settings a Reverie under test starts on.

const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const reverielog = require('./reverielog.cjs');
const nvidia = require('./nvidia.cjs');
const { describeProfile } = require('./compare.cjs');
const { Refusal } = require('./refusal.cjs');
const { sleep, waitFor, alive } = require('./tools.cjs');

// ---- settings for the Reverie under test -----------------------------------

// The recorder settings every run uses, whatever the owner's are.
const PROFILE = { codec: 'av1', fps: 120, bitrateMbps: 150, replaySeconds: 20 };

// The same, with settings from the command line on top: a map of
// reverie.toml keys, `<table>.<key>`, to values. Keys the profile already
// names change it; any other is written to the recorder's settings as it
// is and listed under `set`, so results taken on different settings are
// never compared as if they were the same.
const PROFILE_KEYS = { 'video.codec': 'codec', 'video.fps': 'fps', 'video.bitrate_mbps': 'bitrateMbps', 'replay.seconds': 'replaySeconds' };
const OWN_KEYS = ['video.monitor', 'output.folder'];

function profileWith(overrides = {}) {
    const profile = { ...PROFILE };
    const set = {};
    for (const key of Object.keys(overrides).sort()) {
        const value = overrides[key];
        if (!/^[a-z_]+\.[a-z_]+$/.test(key)) throw new Refusal(`A setting is written <table>.<key>=<value>, such as video.rate_control=quality; got "${key}"`);
        if (OWN_KEYS.includes(key)) throw new Refusal(`${key} is set by the benchmark itself`);
        if (!PROFILE_KEYS[key]) set[key] = value;
        else if (typeof value !== typeof PROFILE[PROFILE_KEYS[key]]) throw new Refusal(`${key} takes a ${typeof PROFILE[PROFILE_KEYS[key]]}, got "${value}"`);
        else profile[PROFILE_KEYS[key]] = value;
    }
    if (Object.keys(set).length) profile.set = set;
    return profile;
}

// Settings that only keep the run clean: the PC's sound on a track of its
// own (the default first track also mixes in the microphone), and no
// "Clip saved" card or chime. A build that doesn't know one of these keys
// is run without them.
const OPTIONAL_SETTINGS = {
    audio: { clip_tracks: 'two', recording_tracks: 'two' },
    notice: { corner: 'off', sound: false },
    updates: { check_automatically: false },
};

// The reverie.toml a run's recorder starts on.
function settings(profile, clips, optional) {
    const tables = {
        video: { codec: profile.codec, fps: profile.fps, bitrate_mbps: profile.bitrateMbps, monitor: 0 },
        replay: { seconds: profile.replaySeconds, storage: 'disk' },
        output: { folder: clips },
    };
    if (optional) for (const [table, values] of Object.entries(OPTIONAL_SETTINGS)) tables[table] = { ...values };
    for (const [key, value] of Object.entries(profile.set || {})) {
        const [table, name] = key.split('.');
        tables[table] = { ...tables[table], [name]: value };
    }
    const lines = [];
    for (const [table, values] of Object.entries(tables)) {
        lines.push(`[${table}]`);
        // JSON's string is a TOML basic string: quotes and backslashes escaped.
        for (const [name, value] of Object.entries(values)) lines.push(`${name} = ${typeof value === 'string' ? JSON.stringify(value) : value}`);
        lines.push('');
    }
    return lines.join('\n');
}

// ---- Reverie as a program on the PC ------------------------------------------

// Every running program named `exe`: [{ pid, path }]. `path` is empty for
// one this account can't look into (one running as administrator, say).
function running(exe) {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='${exe}'" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`],
    { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).filter(Boolean).map(line => {
        const [pid, exe = ''] = line.split('|');
        return { pid: Number(pid), path: exe.trim() };
    });
}

const runningReveries = () => running('reverie.exe');

// glean, Reverie's name until 0.5.0, running: [{ pid, path }]. It holds
// the lock Reverie also takes, so a Reverie under test would not start.
const runningGleans = () => running('glean.exe');

// True when the owner's Reverie is in the middle of a recording.
function ownerRecording() {
    return reverielog.read(path.join(process.env.LOCALAPPDATA || '', 'reverie', 'reverie.log'), 400000).recordingNow;
}

// Asks a Reverie to exit through its tray, and waits until it has.
async function closeReverie(player, pid) {
    try {
        execFileSync(player, ['tray', '--pid', String(pid), '--cmd', 'exit'], { windowsHide: true, stdio: 'ignore' });
        await waitFor(() => !alive(pid), 20, 'Reverie to exit');
    } catch (error) {
        if (!alive(pid)) return;
        throw new Error(`Reverie (process ${pid}) did not exit from its tray: ${error.message}`);
    }
}

// Starts `exe` so that it outlives this benchmark and whatever started the
// benchmark; returns its process id.
//
// A program started the ordinary way belongs to its caller's job object, and
// Windows can end the whole job when a coding agent's session closes. On
// 16 December 2026 the owner's Reverie died as such a session closed, nine
// minutes after a run (most likely this way; not proven). So Windows' own management service (WMI) is asked to start it: the
// new process is that service's child, not ours, and is in none of our jobs,
// also when they forbid breaking away. The flag keeps it out of the
// service's own job.
//
// It gets the account's own environment, as from the Start menu, not this
// process's. That is what the owner's Reverie should have. The Reverie under
// test needs an environment of its own and must not outlive a run, so it is
// still started as a child (`reverie` below).
const CREATE_BREAKAWAY_FROM_JOB = 0x1000000;
function startOutside(exe) {
    let out;
    try {
        // The path goes in through the environment, so no character in it
        // needs escaping.
        out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', [
            "$ErrorActionPreference = 'Stop'",
            `$startup = New-CimInstance -ClientOnly -Namespace root/cimv2 -ClassName Win32_ProcessStartup -Property @{ CreateFlags = [uint32]${CREATE_BREAKAWAY_FROM_JOB} }`,
            '$made = Invoke-CimMethod -Namespace root/cimv2 -ClassName Win32_Process -MethodName Create -Arguments @{ ' +
                "CommandLine = ([string][char]34 + $env:REVERIE_BENCH_START + [char]34); CurrentDirectory = $env:REVERIE_BENCH_START_IN; ProcessStartupInformation = $startup }",
            "'{0}|{1}' -f $made.ReturnValue, $made.ProcessId",
        ].join('; ')], {
            encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, REVERIE_BENCH_START: exe, REVERIE_BENCH_START_IN: path.dirname(exe) },
        });
    } catch (error) {
        throw new Error(`Windows was not able to start it: ${String(error.stderr || error.message).trim()}`);
    }
    const [code, pid] = out.trim().split('|').map(Number);
    if (code !== 0 || !pid) throw new Error(`Windows did not start it (Win32_Process.Create answered ${out.trim()})`);
    return pid;
}

// Starts a Reverie for the owner and checks that it is running, twice: 2 s
// after the start and 3 s after that. Returns its process.
//
// A Reverie that finds another one holding its lock exits at once
// ("already running"), and a Reverie that was ended rather than closed can
// hold the lock for a moment after its process has gone. So a start that
// doesn't last is tried again, and one that never lasts is an error: the
// owner must not be left without their recorder and not be told.
//
// Reverie can also exit because another copy takes over (an update, or the
// installed copy). So a Reverie that wasn't running before the start counts
// as well. One that was, such as a Reverie under test that would not end,
// doesn't.
//
// `pc` is the PC, replaced in the self-test.
const PC = { start: startOutside, list: runningReveries, alive, sleep };
async function startReverie(exe, pc = PC) {
    const list = () => {
        try {
            return pc.list();
        } catch {
            return null;
        }
    };
    // Null when it can't be asked: then only the process started counts.
    const before = list();
    const find = started => {
        if (started !== null && pc.alive(started)) return started;
        const other = before && (list() || []).find(({ pid }) => !before.some(reverie => reverie.pid === pid));
        return other ? other.pid : null;
    };
    let why = '';
    for (let attempt = 0; attempt < 5; attempt++) {
        let pid = null;
        try {
            pid = pc.start(exe);
            why = 'it exited soon after each start';
        } catch (error) {
            why = error.message;
        }
        await pc.sleep(2000);
        pid = find(pid); // also after an error: it may have started all the same
        if (pid === null) continue;
        await pc.sleep(3000);
        pid = find(pid);
        if (pid !== null) return pid;
    }
    throw new Error(`Reverie is not running: ${exe} was started again five times and did not stay up (${why}). Start it by hand.`);
}

// The lock that makes Reverie a single instance (`single_instance` in
// src/platform/tray.rs). True while some Reverie holds it.
const LOCK = 'Local\\reverie-replay-buffer';
function lockHeld() {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$lock = $null; [System.Threading.Mutex]::TryOpenExisting('${LOCK}', [ref]$lock)`], { encoding: 'utf8', windowsHide: true });
    return /True/i.test(out);
}

// Ends a Reverie without asking, and waits until it has gone and has let go
// of the lock: Windows releases that a moment after the process ends, and
// a Reverie started in between would exit as "already running".
async function kill(pid) {
    if (!alive(pid)) return;
    try {
        process.kill(pid);
    } catch { /* it went on its own */ }
    await waitFor(() => !alive(pid), 10, `process ${pid} to end`).catch(() => { });
    await waitFor(() => !lockHeld(), 10, "Reverie's lock to be free").catch(() => { });
}

const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// Which recorder a pass measures, as it is written into the result.
function target(kind, reveriePath) {
    if (kind === 'off') return { kind, path: null };
    if (kind === 'nvidia') {
        if (!fs.existsSync(nvidia.AGENT)) throw new Refusal(`The NVIDIA app's agent is not installed (${nvidia.AGENT})`);
        return { kind, path: nvidia.AGENT, version: 'Instant Replay' };
    }
    let exe = reveriePath;
    if (!exe) {
        const running = runningReveries().filter(reverie => reverie.path);
        if (!running.length) throw new Refusal('No Reverie is running that this account can look into. Pass --reverie <path to reverie.exe>.');
        exe = running[0].path;
    }
    exe = path.resolve(exe);
    if (!fs.existsSync(exe) || !fs.statSync(exe).isFile()) throw new Refusal(`${exe} is not a file`);
    return { kind, path: exe, sha256: sha256(exe), sizeBytes: fs.statSync(exe).size };
}

// ---- the recorders ---------------------------------------------------------------

// The Reverie under test, on settings and folders of its own. Reverie
// finds its files through %APPDATA% and %LOCALAPPDATA%, so pointing those
// at the run folder gives it a private settings file, log and replay
// buffer without any change to Reverie, and leaves the owner's alone.
// (Its settings file is written before it starts, and that %APPDATA% has
// no glean folder, so it never copies anything of glean's.)
function reverie(ctx) {
    let pid = null;
    let logFile = null;
    const log = () => reverielog.read(logFile);
    const end = async () => {
        if (pid !== null) await kill(pid);
        pid = null;
    };
    return {
        kind: 'reverie',
        name: 'reverie',
        sessions: 1,
        settleMs: 5000,
        commands: { save: 'save', 'record-start': 'record', 'record-stop': 'record' },
        version: null,
        get pid() { return pid; },

        async start(runDir, say) {
            const profile = ctx.profile;
            const sandbox = path.join(runDir, 'recorder');
            const roaming = path.join(sandbox, 'Roaming');
            const local = path.join(sandbox, 'Local');
            const clips = path.join(runDir, 'clips');
            logFile = path.join(local, 'reverie', 'reverie.log');
            let rejection = null;
            for (const optional of [true, false]) {
                fs.rmSync(sandbox, { recursive: true, force: true });
                fs.mkdirSync(path.join(roaming, 'reverie'), { recursive: true });
                fs.mkdirSync(path.join(local, 'reverie'), { recursive: true });
                fs.mkdirSync(clips, { recursive: true });
                fs.writeFileSync(path.join(roaming, 'reverie', 'reverie.toml'), settings(profile, clips, optional));
                const child = spawn(ctx.target.path, [], {
                    detached: true, stdio: 'ignore', cwd: path.dirname(ctx.target.path),
                    env: { ...process.env, APPDATA: roaming, LOCALAPPDATA: local },
                });
                // A file Windows won't run (--reverie names any file) would
                // otherwise end Node before the PC is handed back.
                child.on('error', () => { /* it could not be started: seen below as not alive */ });
                child.unref();
                pid = child.pid;
                // From here on, any way out that is not success ends the
                // process: a Reverie left running would hold the encoder and
                // be mistaken for the owner's by the next run.
                try {
                    await waitFor(() => {
                        const now = log();
                        return now.started || now.rejected || now.failed || !alive(pid);
                    }, 40, 'the recorder to start');
                    const started = log();
                    if (started.rejected) {
                        // Reverie says this while it loads its settings, before
                        // it has a tray to take an exit command.
                        rejection = started.rejected;
                        await end();
                        continue;
                    }
                    if (!alive(pid) || !started.started) throw new Error(`The recorder did not start:\n${started.tail}`);
                    try {
                        await waitFor(() => nvidia.encoderSessions(ctx.gpuIndex) === 1, 15, 'one video encoder session');
                    } catch (error) {
                        const others = (await nvidia.encoderProcesses(ctx.gpuIndex)).filter(holder => holder.pid !== pid);
                        if (others.length) throw new Refusal(`Another program is using the video encoder: ${nvidia.describeProcesses(others)}. Run again when it has finished.`);
                        throw error;
                    }
                    const e = started.encoder;
                    if (e.fps !== profile.fps || e.mbps !== profile.bitrateMbps || e.codec.toLowerCase() !== profile.codec) {
                        throw new Error(`The recorder started ${e.codec} ${e.fps} fps ${e.mbps} Mbps, not the ${describeProfile(profile)} it was asked for`);
                    }
                    // Reverie goes on in another mode when the encoder refuses
                    // the one in its settings; that is not the run asked for.
                    if (e.asked) throw new Error(`The recorder runs ${e.rateControl} rate control, not the ${e.asked} its settings ask for`);
                    this.version = started.version;
                    say(`recorder: Reverie ${started.version}${e.rateControl ? `, ${e.rateControl} rate control` : ''}, ${started.tuning || e.codec}`);
                    return;
                } catch (error) {
                    // Through its tray if it has one, so that it lets go
                    // of its lock and its files itself.
                    if (alive(pid)) await closeReverie(ctx.player, pid).catch(() => { });
                    await end();
                    throw error;
                }
            }
            // Reverie falls back to its defaults when it can't read its
            // settings, so going on would measure the wrong thing.
            throw new Refusal(`This Reverie does not accept the settings for the run (${describeProfile(profile)}): ${rejection}`);
        },

        saveDue() { /* the source sends Reverie its commands */ },

        async collect(runDir, scenario) {
            const wanted = (scenario.record ? 1 : 0) + (scenario.save ? 1 : 0);
            // A clip that never arrives is reported by the analysis.
            await waitFor(() => log().saved.length >= wanted, 90, 'the recorder to finish saving').catch(() => { });
            const { replay, recording } = log();
            return { ...(replay && { replay }), ...(recording && { recording }) };
        },

        async stop(runDir) {
            if (pid !== null && alive(pid)) await closeReverie(ctx.player, pid).catch(() => { });
            await end();
            if (logFile && fs.existsSync(logFile)) fs.copyFileSync(logFile, path.join(runDir, 'reverie.log'));
        },
    };
}

function newestClip(folder, since) {
    let best = null;
    const walk = (dir, depth) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) walk(full, depth + 1);
            else if (entry.isFile() && /\.mp4$/i.test(entry.name)) {
                const stat = fs.statSync(full);
                if (stat.mtimeMs >= since && (!best || stat.mtimeMs > best.mtimeMs)) best = { file: full, mtimeMs: stat.mtimeMs };
            }
        }
    };
    walk(folder, 0);
    return best ? best.file : null;
}

// NVIDIA Instant Replay, switched on for the run through the NVIDIA app's
// agent. It takes no tray commands, so the runner tells it when to save,
// and its clip is fetched from the folder the NVIDIA app saves to.
//
// Its work is done by whichever NVIDIA process opens the encoder session
// (a SYSTEM-owned nvcontainer.exe on the NVIDIA app of December 2026), so
// that process is found once it is encoding and sampled as the recorder.
// Its overlay and the compositor do part of the work too: compare the
// system-wide numbers between recorders, not this process's alone.
function instantReplay(ctx, options) {
    let saving = null;
    let savedAt = null;
    let pid = null;
    return {
        kind: 'nvidia',
        name: 'nvidia',
        sessions: 1,
        settleMs: 5000,
        commands: {},
        version: 'Instant Replay',
        process: null,
        get pid() { return pid; },

        async start(runDir, say) {
            await nvidia.setInstantReplay(true);
            await waitFor(() => nvidia.encoderSessions(ctx.gpuIndex) === 1, 20, 'Instant Replay to start encoding');
            // The process counts once it alone has held the encoder across two
            // looks a second apart, and is one of NVIDIA's: its first moments
            // may be handed between containers.
            let found = null;
            for (let attempt = 0; attempt < 5 && !found; attempt++) {
                await sleep(1000);
                const first = await nvidia.encoderProcesses(ctx.gpuIndex);
                await sleep(1000);
                const second = await nvidia.encoderProcesses(ctx.gpuIndex);
                if (first.length === 1 && second.length === 1 && first[0].pid === second[0].pid && /^(nvcontainer|nvidia)/i.test(first[0].name || '')) found = first[0];
            }
            if (found) {
                pid = found.pid;
                this.process = { pid, name: found.name };
                say(`recorder: NVIDIA Instant Replay, encoding in ${found.name} (process ${pid})`);
            } else {
                say('recorder: NVIDIA Instant Replay; the process that encodes could not be told for certain, so it is not sampled on its own');
            }
        },

        // Called when the scene has ended: if another process holds the
        // encoder now, the process sampled was not the one doing the work
        // for the whole run, and its rows are dropped from the result.
        async confirm() {
            if (pid === null) return;
            const holders = await nvidia.encoderProcesses(ctx.gpuIndex);
            if (holders.length !== 1 || holders[0].pid !== pid) {
                this.process.changed = holders.length ? nvidia.describeProcesses(holders) : 'no process';
            }
        },

        saveDue() {
            if (savedAt !== null) return;
            savedAt = Date.now();
            // Kept as a value: a refusal from the NVIDIA app is raised in
            // collect(), not as an unhandled rejection in mid-run.
            saving = nvidia.saveInstantReplay().then(() => null, error => error);
        },

        async collect(runDir) {
            if (savedAt === null) return {};
            const failure = await saving;
            if (failure) throw failure;
            const folder = options.nvidiaFolder || path.join(os.homedir(), 'Videos');
            let found = null;
            await waitFor(() => (found = newestClip(folder, savedAt - 2000)) !== null, 60, 'Instant Replay to write its clip').catch(() => { });
            if (!found) return {};
            // Wait for the writer to let go, then bring the clip into the run.
            await sleep(3000);
            const local = path.join(runDir, 'clips', 'nvidia-replay.mp4');
            fs.mkdirSync(path.dirname(local), { recursive: true });
            try {
                fs.renameSync(found, local);
            } catch {
                fs.copyFileSync(found, local);
                fs.rmSync(found, { force: true });
            }
            return { replay: local };
        },

        async stop() {
            await nvidia.setInstantReplay(false);
        },
    };
}

// Nothing recording: the source alone, for the cost baseline.
const nothing = () => ({
    kind: 'off', name: null, sessions: 0, settleMs: 1000, commands: {}, version: null, pid: null,
    async start() { }, saveDue() { }, async collect() { return {}; }, async stop() { },
});

function create(kind, ctx, options) {
    if (kind === 'reverie') return reverie(ctx);
    if (kind === 'nvidia') return instantReplay(ctx, options);
    return nothing();
}

module.exports = { create, target, profileWith, settings, runningReveries, runningGleans, ownerRecording, closeReverie, startReverie, PROFILE, KINDS: ['reverie', 'nvidia', 'off'] };
