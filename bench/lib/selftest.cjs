'use strict';
// Checks the measuring instrument itself, with no GPU and no recorder.
//
// It encodes the scene in software (libsvtav1 + AAC) into clips with known
// properties, some of them deliberately wrong, and requires the analysis
// to report exactly what was put in: a clean clip is clean, one repeated
// and one skipped frame are counted, 80 ms of audio delay is measured as
// 80 ms, a missing tail is seen, a blurrier encode scores lower and is
// flagged as a regression, the scene's hard stretch takes more bits than its
// easy one and each is scored on its own, a clip that was never saved fails
// the pass. It also checks that a run hands the owner's Reverie back
// (selftest-handback.cjs). With `--pipeline`, Reverie's own replay ring and MP4 writers then
// handle the clean stream (tests/bench_pipeline.rs) and their output is
// held to the same checks.
//
// This is the part of the benchmark that runs in CI.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const scene = require('./scene.cjs');
const analyze = require('./analyze.cjs');
const clip = require('./clip.cjs');
const compare = require('./compare.cjs');
const reverielog = require('./reverielog.cjs');
const measure = require('./measure.cjs');
const nvidia = require('./nvidia.cjs');
const source = require('./source.cjs');
const { run, write, threads } = require('./tools.cjs');
const handback = require('./selftest-handback.cjs');
const runner = require('./run.cjs');

const FPS = 120;
// Reverie 0.5.2's account of a saved replay on the owner's PC, 16 December
// 2026: 765 frames thrown away over 21 seconds.
const HELD_LINE = 'held frames in the saved clip (20.9 s): 2520 ticks with busy picture, 0 holds (0 held frames); 0 holds while the video loop itself was late (a tick ran a frame late, or read late and took the next tick\'s frame) and 0 with an unclear cause (a tick read late and took the next tick\'s frame, but its own was never captured), both not counted below; of the other holds, the frame each missed was composed 0 before the held tick last read the pool (delivered late), 0 0-1 ms after that read, 0 1-2 ms after, 0 2-4 ms after, 0 over 4 ms after; time between the frames either side of the hold: 0 under 1.5 frame intervals (frames kept coming, one just missed its tick), 0 1.5 or more (no frame captured in between: the screen did not update, or capture did not deliver one); 0 holds next to a thrown-away frame (routine when the monitor is faster than the recording); 765 frames thrown away (a newer one was in the pool); 0 ticks found no frame and waited for one (until about half a frame interval after the tick), 0 of them got it; age of the frame a busy tick took: 10% under 1.0 ms, half under 5.5 ms, 90% under 6.0 ms; 90 frames stamped after the tick that took them (clocks disagree?); busy ticks, frames thrown away, waits and ages are counted over the 21 whole seconds it touches; the saved file ends with its audio, so holds in the last part of this span (usually about 250 ms, at most 1 s) may fall after the file\'s end';
const SOURCE_HZ = 240;

// The click track as a clip hears it: clip time t is source time
// t + sourceStart, and the sound arrives `delayMs` late.
function clickAudio(seconds, sourceStart, delayMs) {
    const template = measure.clickTemplate();
    const samples = new Int16Array(Math.round(seconds * measure.CLICK_RATE));
    for (let i = 0; i < samples.length; i++) {
        const at = Math.round((i / measure.CLICK_RATE + sourceStart - delayMs / 1000) * measure.CLICK_RATE);
        const phase = ((at % measure.CLICK_RATE) + measure.CLICK_RATE) % measure.CLICK_RATE;
        if (phase < measure.CLICK_SAMPLES) samples[i] = Math.round(32767 * 0.25 * template[phase]);
    }
    return Buffer.from(samples.buffer);
}

// Encodes a clip whose k-th frame shows source present `counters[k]`.
async function encode(file, sceneData, counters, { crf, delayMs = 0, matrix = 'bt709', box = false }) {
    const audio = `${file}.pcm`;
    fs.writeFileSync(audio, clickAudio(counters.length / FPS, counters[0] / SOURCE_HZ, delayMs));
    const frame = Buffer.alloc(scene.WIDTH * scene.HEIGHT * 4);
    const filters = [`scale=out_color_matrix=${matrix}:out_range=limited`, 'format=yuv420p'];
    if (box) filters.push(`drawbox=${scene.ROI.hud.join(':')}:white:fill:enable='between(n,24,59)'`);
    await run('ffmpeg', ['-v', 'error', '-nostdin', '-y',
        '-f', 'rawvideo', '-pixel_format', 'bgra', '-video_size', `${scene.WIDTH}x${scene.HEIGHT}`, '-framerate', String(FPS), '-i', 'pipe:0',
        '-f', 's16le', '-ar', String(measure.CLICK_RATE), '-ac', '1', '-i', audio,
        '-vf', filters.join(','),
        '-c:v', 'libsvtav1', '-preset', '8', '-crf', String(crf),
        '-svtav1-params', `lp=${Math.min(threads(), 8)}:keyint=${FPS}:irefresh-type=2:scd=0:pred-struct=1:enable-tf=0:color-primaries=bt709:transfer-characteristics=bt709:matrix-coefficients=bt709:color-range=studio`,
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-video_track_timescale', '120000', file], {
        input: async stdin => {
            for (const counter of counters) {
                const sceneIndex = counter % scene.LOOP;
                scene.composeFrame(sceneData, sceneIndex, frame);
                scene.paintMarkers(frame, { counter, sceneIndex, audioMs: (counter * 1000) / SOURCE_HZ, audioValid: true });
                await write(stdin, frame);
            }
        },
    });
    fs.unlinkSync(audio);
}

// A run folder as the live runner leaves it, for a source that presented
// perfectly at 240 Hz for `seconds`. `expect` says which clips the
// scenario asked for; by default, the ones it got.
function fakeRun(dir, { seconds, events, clips, mode = 'reverie', expect = clips }) {
    fs.mkdirSync(dir, { recursive: true });
    const frequency = 10000000;
    const startQpc = 5000000000;
    const startUtcMs = 1800000000000;
    const presents = seconds * SOURCE_HZ;
    const qpc = n => BigInt(startQpc + Math.round((n * frequency) / SOURCE_HZ));
    fs.writeFileSync(path.join(dir, 'frames.bin'), clip.packFrames(Array.from({ length: presents }, (_, n) => ({
        counter: n, sceneIndex: n % scene.LOOP, qpc: qpc(n), audioMs: Math.floor((n * 1000) / SOURCE_HZ),
    }))));
    fs.writeFileSync(path.join(dir, 'player.json'), JSON.stringify({
        qpcFrequency: frequency, startQpc, startUtcMs, presents, occludedPresents: 0, exit: 0,
        display: { width: scene.WIDTH, height: scene.HEIGHT, hz: SOURCE_HZ },
        options: { seconds, sync: 1, step: 1, load: 0, timebase: 'present' },
        audio: { playing: true, latencyHns: 0, problem: '' },
        events: Object.entries(events).map(([name, at]) => ({
            name, at, fired: true, command: 0, posted: false, counter: Math.round(at * SOURCE_HZ), qpc: Number(qpc(at * SOURCE_HZ)),
        })),
        seconds: Array.from({ length: seconds - 1 }, (_, i) => ({ t: i + 1, presents: (i + 1) * SOURCE_HZ, fps: SOURCE_HZ, foreground: true, uncovered: true })),
    }));
    const gpu = [nvidia.HEADER];
    const system = [measure.sampleHeader('reverie', 'dwm')];
    // Recording takes 300 MiB of video memory (the recorder 320 of its own,
    // the compositor 150 more), 200 MiB of RAM, 0.03 cores of the
    // compositor's CPU and 1.5 points of its 3D engine over recording off.
    const off = mode === 'off';
    for (let ms = 0; ms <= seconds * 1000; ms += 250) {
        gpu.push([startUtcMs + ms, 40, off ? 0 : 20, off ? 0 : 1, 120, off ? 3000 : 3300, 150, 50, 2700].join(','));
        system.push([startUtcMs + ms, 5, off ? 20000 : 19800, (ms / 1000) * 0.1, 200, 150, 4, 20, 0, 320,
            (ms / 1000) * (off ? 0.05 : 0.08), 120, 400, off ? 2 : 3.5, 0, 0, off ? 500 : 650].join(','));
    }
    fs.writeFileSync(path.join(dir, 'nvidia.csv'), gpu.join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'samples.csv'), system.join('\n') + '\n');
    // Every process's CPU, read every 250 ms. Over the cost window (readings
    // at 0.25 to 1.75 s), recording adds 0.03 cores in the compositor, 0.02
    // of interrupts, 0.01 of DPCs, 0.02 in a process with a comma in its name
    // and 0.01 in one called "constructor", and takes 0.01 from the audio
    // engine. A worker that used 0.04 cores exits just after 1 s: 0.02 over the
    // window. svchost's pid 22 is given to a new svchost at 1 s, which starts
    // from zero: svchost moves by under 0.005, so it isn't listed.
    const processes = ['utcMs,pid,started,cpuSec,name'];
    for (let ms = 0; ms <= seconds * 1000; ms += 250) {
        const t = ms / 1000;
        const rows = [[10, 1, t * (off ? 0.05 : 0.08), 'dwm'], [20, 2, t * 0.5, 'BenchSource'], [21, 3, 3 + t * 0.01, 'svchost'],
            [23, 4, t * (off ? 0.03 : 0.02), 'audiodg'], [-1, 0, 100 + t * (off ? 0.1 : 0.12), '(interrupts)'],
            [-1, 0, 50 + t * (off ? 0.02 : 0.03), '(DPCs)']];
        if (off || t < 1) rows.push([22, 5, t * 0.01, 'svchost']);
        else rows.push([22, 6, (t - 1) * 0.01, 'svchost']);
        if (!off) rows.push([30, 7, t * 0.02, 'odd,name'], [31, 8, t * 0.01, 'constructor']);
        if (!off && t <= 1) rows.push([40, 9, 5 + t * 0.04, 'worker']);
        // Busy until the window, then idle, and missing from the window's
        // first reading in the recording run: nothing in the window.
        if (off || ms !== 250) rows.push([50, 10, 360 + Math.min(t, 0.25), 'idle']);
        processes.push(...rows.map(([pid, started, cpu, name]) => `${startUtcMs + ms},${pid},${started},${cpu.toFixed(4)},${name}`));
    }
    fs.writeFileSync(path.join(dir, 'processes.csv'), processes.join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'reverie.log'), [
        '2026-01-01 00:00:00 INFO  Reverie 9.9.9 starting',
        '2026-01-01 00:00:01 INFO  starting encoder 2560x1440 @ 120 fps, 150 Mbps, AV1',
        `2026-01-01 00:00:30 INFO  ${HELD_LINE}`,
        '2026-01-01 00:01:00 INFO  health: video 7200 ticks (7200 new frames, 0 repeats, 0 late, 0 skips), 1 encoder starts, 0 pipeline restarts; audio 0 late buffers, 3 drift fixes, 0 captures lost; buffer on the SSD (1 MB file)',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
        mode, recorder: mode === 'off' ? null : { name: 'reverie' }, clips,
        scenario: { name: 'selftest', expectFps: SOURCE_HZ, expectedStep: 2, save: Boolean(expect.replay), record: Boolean(expect.recording) },
    }));
    return dir;
}

const near = (value, target, tolerance, what) =>
    assert.ok(Math.abs(value - target) <= tolerance, `${what}: expected ${target} +/- ${tolerance}, got ${value}`);

async function selftest({ workDir, cacheDir, withPipeline, keep }) {
    const log = message => console.log(`selftest: ${message}`);
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { recursive: true });

    // 1. The scene is the pinned one, and markers survive a round trip.
    const { scene: sceneData, sha256 } = scene.load(cacheDir);
    assert.equal(sha256, scene.SCENE_SHA256);
    const fields = { counter: 7654321, sceneIndex: scene.LOOP - 1, audioMs: 16777215, audioValid: true };
    const levels = Uint8Array.from(scene.encodeMarkers(fields), bit => (bit ? 235 : 16));
    assert.deepEqual(scene.decodeMarkers(levels), fields);
    levels[5] = levels[5] > 128 ? 16 : 235;
    assert.equal(scene.decodeMarkers(levels), null, 'a flipped marker bit must fail the checksum');
    log(`scene ${sha256.slice(0, 16)}... and marker round trip`);

    // 1b. Reverie's log is read in every wording a Reverie (or glean, its
    // name before 0.5.0) has written. A run waits for the encoder line, so
    // a wording it doesn't know stalls it.
    const stamp = '2026-01-01 00:00:01 INFO  ';
    for (const [line, mbps, rateControl, asked = null] of [
        ['starting encoder 2560x1440 @ 120 fps, 150 Mbps, AV1', 150, null], // 0.4.3
        ['starting encoder 2560x1440 @ 120 fps, 300 Mbps ceiling, quality 28 rate control, AV1', 300, 'quality 28'],
        ['started encoder 2560x1440 @ 120 fps, 150 Mbps ceiling, flat rate control, AV1', 150, 'flat'],
        ['started encoder 2560x1440 @ 120 fps, 300 Mbps ceiling, peak, average 150 Mbps rate control, AV1', 300, 'peak, average 150 Mbps'],
        ['started encoder 2560x1440 @ 120 fps, 150 Mbps ceiling, quality 20 rate control, AV1', 150, 'quality 20'], // the default after 0.4.3
        ['started encoder 2560x1440 @ 120 fps, 150 Mbps ceiling, flat rate control (asked for quality 20), AV1', 150, 'flat', 'quality 20'],
        ['started encoder 2560x1440 @ 120 fps, 300 Mbps ceiling, flat rate control (asked for peak, average 150 Mbps), AV1', 300, 'flat', 'peak, average 150 Mbps'],
    ]) {
        const read = reverielog.parse(`${stamp}Reverie 9.9.9 starting\n${stamp}${line}\n`);
        assert.ok(read.started, `Reverie's encoder line was not recognised: ${line}`);
        assert.equal(read.version, '9.9.9');
        assert.deepEqual(read.encoder, { width: 2560, height: 1440, fps: 120, mbps, rateControl, asked, codec: 'AV1' });
        assert.equal(read.health, null, 'a log with no health line has no counters');
    }
    assert.equal(reverielog.parse(`${stamp}glean 0.4.7 starting\n`).version, '0.4.7', "glean's start line, before the rename");
    const refused = "2026-01-01 00:00:01 ERROR settings: C:\\x\\reverie.toml doesn't load (unknown field `quality`); moving it to C:\\x\\reverie.toml.bad and using the defaults";
    assert.ok(reverielog.parse(refused + '\n').rejected, 'a settings file Reverie set aside must be noticed');
    assert.ok(reverielog.parse(`${stamp}not starting: glean is running\n`).failed, 'a Reverie that would not start next to glean must be noticed');
    assert.deepEqual(reverielog.parse(`${stamp}${HELD_LINE}\n`).held, { clipSeconds: 20.9, thrown: 765, seconds: 21 }, 'frames thrown away in a saved replay');
    const noBusy = `${stamp}held frames in the saved clip (20.9 s): no busy picture\n`;
    assert.equal(reverielog.parse(noBusy).held, null, 'a replay with no busy picture');
    assert.equal(reverielog.parse(`${stamp}${HELD_LINE}\n${noBusy}`).held, null, 'only the newest replay counts');
    const incomplete = HELD_LINE.replace('; age of', '; INCOMPLETE: 3 ticks were not counted; age of');
    assert.equal(reverielog.parse(`${stamp}${incomplete}\n`).held, null, 'incomplete counts');
    // The two-buffer share needs a one-buffer mode (0.5.1 on) and is capped by
    // one thrown away a tick: at 60 fps of a 240 fps source, 60 a second.
    const held = { clipSeconds: 20, thrown: 640, seconds: 20 };
    const scene240 = { expectFps: 240 };
    assert.deepEqual(analyze.buffers({ held, version: '0.5.2', encoder: { fps: 120 } }, scene240), { thrownPerSecond: 32, twoBuffersPct: 24 });
    assert.deepEqual(analyze.buffers({ held, version: '0.5.0', encoder: { fps: 120 } }, scene240), { thrownPerSecond: 32 }, 'no share before 0.5.1');
    assert.equal(analyze.buffers({ held, version: '0.5.2', encoder: { fps: 60 } }, scene240).twoBuffersPct, 50, 'one thrown away a tick at most');
    assert.deepEqual(analyze.buffers({ held, version: '0.5.2', encoder: { fps: 120 } }, { expectFps: 120 }), { thrownPerSecond: 32 }, 'a source no faster than the recording');

    // 2. The source builds with the compiler Windows ships, and draws the
    // same marker bits the analysis expects (the two are written twice,
    // once in C# and once here).
    if (process.platform === 'win32') {
        const exe = source.build(cacheDir);
        const info = JSON.parse(execFileSync(exe, ['info'], { encoding: 'utf8', windowsHide: true }));
        assert.ok(info.display.width > 0);
        for (const sample of [fields, { counter: 1, sceneIndex: 0, audioMs: 0, audioValid: false }, { counter: 16777215, sceneIndex: 2049, audioMs: 123456, audioValid: true }]) {
            const drawn = execFileSync(exe, ['markers', '--counter', String(sample.counter), '--scene', String(sample.sceneIndex),
                '--audio-ms', String(sample.audioValid ? sample.audioMs : -1)], { encoding: 'utf8', windowsHide: true }).trim();
            assert.equal(drawn, Array.from(scene.encodeMarkers(sample)).join(''), 'the source and the analysis must agree on the marker bits');
        }
        log(`source player built (${path.basename(exe)}), display ${info.display.width}x${info.display.height} at ${info.display.hz} Hz, markers agree`);
    }

    // 2b. A run leaves the owner's Reverie running, or says that it isn't.
    await handback.check(workDir, log);

    // 3. Clips with known contents. Frame k of a faithful 120 fps recording
    // of the 240 Hz source shows present first + 2k. The clips straddle the
    // scene's two stretches: a second and a half of easy, then of hard.
    const first = scene.STRETCH - 1.5 * SOURCE_HZ;
    const seconds = 10; // how long the pretend source ran: past the clips' last frame
    const count = 3 * FPS;
    const clean = Array.from({ length: count }, (_, k) => first + 2 * k);
    // One repeat (frame 100 shows frame 99's picture again), then one
    // skipped source step at frame 200.
    const faulty = [];
    for (let k = 0, counter = first; k < count; k++) {
        if (k > 0 && k !== 100) counter += k === 200 ? 4 : 2;
        faulty.push(counter);
    }
    const files = { clean: path.join(workDir, 'clean.mp4'), faulty: path.join(workDir, 'faulty.mp4'), blurry: path.join(workDir, 'blurry.mp4') };
    await encode(files.clean, sceneData, clean, { crf: 30 });
    await encode(files.faulty, sceneData, faulty, { crf: 30, delayMs: 80 });
    await encode(files.blurry, sceneData, clean, { crf: 60 });
    log('encoded three software clips');

    const lastTime = clean[count - 1] / SOURCE_HZ;
    const events = { 'cost-begin': 0.2, 'cost-end': 1.8, 'record-start': first / SOURCE_HZ, 'record-stop': lastTime + 0.2, save: lastTime + 0.1 };
    const runs = {};
    for (const [name, clips] of Object.entries({
        clean: { replay: files.clean, recording: files.clean },
        faulty: { replay: files.faulty },
        blurry: { replay: files.blurry },
    })) {
        runs[name] = await analyze.analyzeRun(fakeRun(path.join(workDir, name), { seconds, events, clips }), sceneData);
        assert.deepEqual(runs[name].problems, [], `${name}: ${runs[name].problems.join('; ')}`);
    }
    const off = await analyze.analyzeRun(fakeRun(path.join(workDir, 'off'), { seconds, events, clips: {}, mode: 'off' }), sceneData);

    // 4. The clean clip measures clean.
    const c = runs.clean.metrics;
    assert.equal(c['replay.playable'], 1);
    assert.equal(c['smooth.repeatPct'], 0);
    assert.equal(c['smooth.onCadencePct'], 100);
    assert.equal(c['smooth.backwards'], 0);
    assert.equal(c['smooth.invalidMarkers'], 0);
    near(c['smooth.uniqueFps'], 120, 0.05, 'unique fps');
    near(c['smooth.tsErrorP99Ms'], 0, 0.05, 'timestamp error');
    near(c['smooth.cadenceMeanAbsMs'], 0, 0.01, 'cadence error');
    near(c['sync.lagMeanMs'], 0, 3, 'audio lag of an in-sync clip');
    assert.ok(c['sync.clicks'] >= 2, 'clicks found');
    near(c['replay.tailGapMs'], 100, 1, 'replay tail gap');
    near(c['replay.durationS'], count / FPS, 0.02, 'replay length');
    near(c['recording.startLatencyMs'], 0, 1, 'recording start latency');
    near(c['recording.endGapMs'], 200, 1, 'recording end gap');
    assert.ok(c['quality.vmaf'] > 80 && c['quality.psnrY'] > 30, `clean quality: VMAF ${c['quality.vmaf']}, PSNR ${c['quality.psnrY']}`);
    near(c['cost.sourceFps'], SOURCE_HZ, 0.01, 'source fps');
    near(c['cost.recorderCpuCores'], 0.1, 0.001, 'recorder CPU');
    assert.equal(c['health.pipelineRestarts'], 0);
    log(`clean clip: VMAF ${c['quality.vmaf']}, audio lag ${c['sync.lagMeanMs']} ms, ${c['smooth.uniqueFps']} unique fps`);

    // 4b. The two stretches are told apart: at one quality setting the hard
    // one takes several times the bits and still comes out worse.
    const rate = runs.clean.details.replay.bitrate;
    assert.deepEqual(rate.perSecond.map(second => second.stretch), ['easy', 'mixed', 'hard']);
    assert.ok(c['hard.bitrateMbps'] > 3 * c['easy.bitrateMbps'], `hard stretch ${c['hard.bitrateMbps']} Mbps against easy ${c['easy.bitrateMbps']} Mbps`);
    assert.ok(c['hard.psnrY'] < c['easy.psnrY'], `hard stretch PSNR ${c['hard.psnrY']} should be below easy ${c['easy.psnrY']}`);
    assert.ok(c['quality.psnrY'] < c['easy.psnrY'] && c['quality.psnrY'] > c['hard.psnrY'], 'the whole clip scores between its stretches');
    assert.ok(c['quality.peakSecondMbps'] >= c['hard.bitrateMbps'] * 0.9, 'the busiest second is in the hard stretch');
    near((rate.perSecond[0].mbps + rate.perSecond[1].mbps + rate.perSecond[2].mbps) / 3, c['quality.bitrateMbps'], c['quality.bitrateMbps'] * 0.02, 'seconds add up to the clip');
    log(`stretches: easy ${c['easy.bitrateMbps']} Mbps at ${c['easy.psnrY']} dB, hard ${c['hard.bitrateMbps']} Mbps at ${c['hard.psnrY']} dB`);

    // 4c. Both files say BT.709. Only one used it.
    const color = runs.clean.details.replay.quality.matrix;
    assert.equal(color.tagged, 'bt709');
    assert.equal(color.measured, 'bt709');
    near(color.weights[1], 0.7152, 0.02, 'BT.709 green weight');
    assert.equal(c['quality.coveredFrames'], 0);
    assert.equal(c['quality.psnrYMatched'], undefined);
    const mislabeled = path.join(workDir, 'mislabeled.mp4');
    await encode(mislabeled, sceneData, clean.slice(120, 300), { crf: 30, matrix: 'bt601' });
    const other = await analyze.analyzeRun(fakeRun(path.join(workDir, 'mislabeled'), {
        seconds, events, clips: { replay: mislabeled },
    }), sceneData);
    assert.deepEqual(other.problems, []);
    const fit = other.details.replay.quality.matrix;
    assert.equal(fit.tagged, 'bt709');
    assert.equal(fit.measured, 'bt601');
    near(fit.weights[1], 0.587, 0.02, 'BT.601 green weight');
    const m = other.metrics;
    for (const group of ['quality', 'easy', 'hard']) {
        assert.ok(m[`${group}.psnrYMatched`] > m[`${group}.psnrY`] + 3, `${group}: BT.601 reference`);
        for (const name of Object.keys(scene.ROI)) assert.ok(m[`${group}.${name}PsnrYMatched`] > 0);
    }
    const pass = { notes: [], valid: true, metrics: {}, scenarios: { test: { recorded: other.details } } };
    assert.match(compare.assess(pass, null).notes.join(' '), /shifted colors/);
    log(`BT.709 and mislabeled BT.601 identified, easy PSNR ${m['easy.psnrY']} dB, matched ${m['easy.psnrYMatched']} dB`);

    // 4d. A box over the text leaves the rest of the hard stretch intact.
    const boxed = path.join(workDir, 'boxed.mp4');
    await encode(boxed, sceneData, clean.slice(180, 324), { crf: 30, box: true });
    fakeRun(path.join(workDir, 'boxed'), { seconds, events, clips: { replay: boxed } });
    fs.writeFileSync(path.join(workDir, 'pass.json'), JSON.stringify({ target: {}, runs: { test: { recorded: 'boxed' } } }));
    const covered = await analyze.score(workDir, sceneData, { keepClips: true }, () => {});
    const q = covered.scenarios.test.recorded.replay.quality;
    assert.equal(q.matrix.measured, 'bt709');
    assert.equal(q.coveredFrames, 36);
    assert.deepEqual(q.coveredRanges, [[0.2, 0.5]]);
    assert.ok(q.stretches.hard.psnrYNoCorner > q.stretches.hard.psnrY + 10);
    near(q.psnrYNoCorner, c['hard.psnrYNoCorner'], 2, 'PSNR without the covered corner');
    assert.match(covered.covered.join(' '), /36 frames.*0.2.*0.5.*hard stretch/);
    assert.equal(covered.valid, true);
    assert.throws(() => compare.baselineOf([covered]), /usable pass/);
    log(`box detected on ${q.coveredFrames} frames, PSNR ${q.psnrY} dB, without corner ${q.psnrYNoCorner} dB`);

    // 5. Injected faults are measured as injected.
    const f = runs.faulty;
    assert.equal(f.details.replay.smooth.repeats, 1, 'one repeated frame');
    assert.equal(f.details.replay.smooth.jumps, 1, 'one skipped step');
    assert.equal(f.details.replay.smooth.shortSteps, 0);
    near(f.metrics['smooth.longestHoldMs'], 2000 / FPS, 0.01, 'longest hold');
    near(f.metrics['sync.lagMeanMs'], 80, 3, 'audio lag of a clip with 80 ms of delay');
    log(`faulty clip: 1 repeat, 1 skip, audio lag ${f.metrics['sync.lagMeanMs']} ms`);

    // 6. A worse encode scores lower everywhere and is flagged.
    const b = runs.blurry.metrics;
    for (const key of ['quality.vmaf', 'quality.psnrY', 'quality.ssim', 'quality.detailPsnrY', 'quality.darkPsnrY', 'quality.hudSsim', 'easy.psnrY', 'hard.psnrY', 'hard.vmaf']) {
        assert.ok(b[key] < c[key], `${key}: blurry ${b[key]} should be below clean ${c[key]}`);
    }
    assert.ok(c['quality.vmaf'] - b['quality.vmaf'] > 3, 'the blurry clip loses more than 3 VMAF');
    // These clips are three seconds long, too short for the limit on how
    // many clicks a real replay must contain.
    const judged = metrics => Object.fromEntries(Object.entries(metrics).filter(([key]) => !key.endsWith('sync.clicks')));
    const cleanMetrics = judged(analyze.combine('selftest', off, runs.clean));
    const blurryMetrics = judged(analyze.combine('selftest', off, runs.blurry));
    near(cleanMetrics['selftest.cost.fpsLossPct'], 0, 0.01, 'fps loss');
    near(cleanMetrics['selftest.cost.gpuMemoryMiBOverOff'], 300, 0.5, 'video memory over off');
    near(cleanMetrics['selftest.cost.availableMiBDropOverOff'], 200, 0.5, 'RAM taken from programs');
    near(cleanMetrics['selftest.cost.dwmCpuCoresOverOff'], 0.03, 0.001, 'compositor CPU over off');
    near(cleanMetrics['selftest.cost.dwmGpu3dPctOverOff'], 1.5, 0.01, 'compositor 3D engine over off');
    // Each process's own video memory, the compositor's over off, and how
    // long two capture buffers were free: 765 / 21 = 36.4 thrown away a
    // second, (36.4 - 4) / (240 - 120 - 4) = 28%.
    assert.equal(cleanMetrics['selftest.cost.recorderGpuDedicatedMiB'], 320, 'recorder video memory');
    assert.equal(cleanMetrics['selftest.cost.dwmGpuDedicatedMiBOverOff'], 150, 'compositor video memory over off');
    assert.equal(cleanMetrics['selftest.health.thrownPerSecond'], 36.4, 'frames thrown away a second');
    assert.equal(cleanMetrics['selftest.health.twoBuffersPct'], 28, 'share with two buffers free');
    // Every process's CPU over off, by name.
    const added = analyze.processesOverOff(off, runs.clean);
    assert.deepEqual(added, { dwm: 0.03, '(interrupts)': 0.02, 'odd,name': 0.02, worker: 0.02, constructor: 0.01, '(DPCs)': 0.01, audiodg: -0.01 },
        'CPU each process added');
    // Too few readings in the window to stand for it: none listed.
    const start = 1800000000000; // fakeRun's startUtcMs
    const processFile = path.join(workDir, 'clean', 'processes.csv');
    assert.ok(measure.processCores(processFile, start + 200, start + 1800), 'the whole window');
    assert.equal(measure.processCores(processFile, start + 200, start + 600), null, 'two readings 0.25 s apart for a 0.4 s window');
    // Readings every 2 s that stop 6 s before the end of a 20 s window: they
    // cover 70% of it, but leave a gap.
    const stopped = path.join(workDir, 'stopped-processes.csv');
    fs.writeFileSync(stopped, ['utcMs,pid,started,cpuSec,name', ...[0, 2, 4, 6, 8, 10, 12, 14].map(t => `${start + t * 1000},10,1,${t * 0.1},dwm`)].join('\n'));
    assert.ok(measure.processCores(stopped, start, start + 18000), 'a window the readings cover');
    assert.equal(measure.processCores(stopped, start, start + 20000), null, 'a gap at the end of the window');
    // The cut at 0.005 cores holds to the moves themselves.
    const cores = list => ({ details: { cost: { processCores: list } } });
    assert.deepEqual(analyze.processesOverOff(cores({ a: 0.0004, b: 0.01 }), cores({ a: 0.0052, b: 0.015 })), { b: 0.005 }, 'the 0.005 cut');
    assert.equal(analyze.processesOverOff(off, { details: { cost: {} } }), null, 'a run from before processes.csv');
    const page = compare.markdown({
        label: 'x', target: { kind: 'reverie' }, profile: { codec: 'av1', fps: FPS, bitrateMbps: 150, replaySeconds: 20 },
        env: { display: {} }, metrics: cleanMetrics, scenarios: { selftest: { processesOverOff: { ...added, 360: -0.006 } } },
    }, compare.judge(cleanMetrics, null), null);
    assert.match(page, /over recording off, in cores \(moves of 0.005 or more\): dwm \+0.03, .*odd,name \+0.02.*, 360 -0.006, audiodg -0.01\n/);
    const jitter = offset => Object.fromEntries(Object.entries(cleanMetrics).map(([key, value]) => [key, key.endsWith('quality.vmaf') ? value + offset : value]));
    const baseline = { metrics: compare.statistics([jitter(-0.1), jitter(0), jitter(0.1)]) };
    const same = compare.judge(cleanMetrics, baseline);
    assert.equal(same.verdict, 'pass', JSON.stringify(same.rows.filter(row => !['ok', 'info'].includes(row.verdict))));
    // Results from either side of the change still compare.
    const old = { 'test.quality.psnrY': m['quality.psnrY'] };
    const current = { ...old, 'test.quality.psnrYMatched': m['quality.psnrYMatched'], 'test.quality.psnrYNoCorner': m['quality.psnrYNoCorner'] };
    assert.equal(compare.judge(old, { metrics: compare.statistics([current]) }).verdict, 'pass');
    assert.equal(compare.judge(current, { metrics: compare.statistics([old]) }).verdict, 'pass');
    const worse = compare.judge(blurryMetrics, baseline);
    assert.equal(worse.verdict, 'fail');
    assert.ok(worse.rows.some(row => row.key === 'selftest.quality.vmaf' && row.verdict === 'regression'), 'VMAF regression flagged');
    const better = compare.judge(cleanMetrics, { metrics: compare.statistics([blurryMetrics, blurryMetrics]) });
    assert.ok(better.rows.some(row => row.key === 'selftest.quality.vmaf' && row.verdict === 'improvement'), 'VMAF improvement flagged');
    log(`blurry clip: VMAF ${b['quality.vmaf']}, flagged as a regression`);

    // 7. What the recorder failed to do fails the pass; it does not make
    // the pass "unusable". A clip that was asked for and never saved:
    const unsaved = await analyze.analyzeRun(fakeRun(path.join(workDir, 'unsaved'), { seconds, events, clips: {}, expect: { replay: true, recording: true } }), sceneData);
    assert.deepEqual(unsaved.problems, []);
    assert.equal(unsaved.metrics['replay.playable'], 0);
    assert.equal(unsaved.metrics['recording.playable'], 0);
    const failed = compare.judge(analyze.combine('selftest', off, unsaved), baseline);
    assert.equal(failed.verdict, 'fail');
    assert.ok(failed.rows.some(row => row.key === 'selftest.replay.playable' && row.verdict === 'gate'), 'a missing replay breaks a hard limit');
    log('a clip that was never saved fails the pass');

    // 7b. Resource samples with holes. A process whose CPU time couldn't be
    // read keeps its memory and GPU readings; a sampler that stopped early
    // makes the run unusable rather than reporting a moment as the window.
    const rewrite = (dir, edit, name = 'samples.csv') => {
        const file = path.join(dir, name);
        const [header, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n');
        fs.writeFileSync(file, [header, ...edit(rows)].join('\n') + '\n');
        return dir;
    };
    const noCpu = rewrite(fakeRun(path.join(workDir, 'no-cpu'), { seconds, events, clips: {} }), rows => rows.map(row => {
        const cells = row.split(',');
        cells[3] = '';
        return cells.join(',');
    }));
    const holed = (await analyze.analyzeRun(noCpu, sceneData)).details.cost;
    assert.equal(holed.recorderCpuCores, undefined, 'no recorder CPU without CPU readings');
    near(holed.recorderPrivateMiB, 150, 0.01, 'recorder RAM without CPU readings');
    near(holed.recorderGpuEncodePct, 20, 0.01, 'recorder encode engine without CPU readings');
    const short = rewrite(fakeRun(path.join(workDir, 'short'), { seconds, events, clips: {} }), rows => rows.slice(2, 3));
    const cut = await analyze.analyzeRun(short, sceneData);
    assert.ok(cut.problems.some(problem => /system readings/.test(problem)), `a sampler that stopped early: ${cut.problems}`);
    // nvidia-smi rows that came back "[N/A]" are written with empty cells,
    // and don't count as readings.
    const blank = rewrite(fakeRun(path.join(workDir, 'gpu-blank'), { seconds, events, clips: {} }), rows => rows.map(row => {
        const cells = row.split(',');
        return [cells[0], ...cells.slice(1).map(() => '')].join(',');
    }), 'nvidia.csv');
    const unread = await analyze.analyzeRun(blank, sceneData);
    assert.ok(unread.problems.some(problem => /GPU readings/.test(problem)), `GPU rows without numbers: ${unread.problems}`);
    // A sampler that died before its header leaves an empty file.
    const emptyDir = fakeRun(path.join(workDir, 'empty-samples'), { seconds, events, clips: {} });
    fs.writeFileSync(path.join(emptyDir, 'samples.csv'), '');
    const empty = await analyze.analyzeRun(emptyDir, sceneData);
    assert.ok(empty.problems.some(problem => /0 complete system readings/.test(problem)), `an empty sample file: ${empty.problems}`);
    // Instant Replay's process rows are optional in a comparison; Reverie's are not.
    const withProcess = { 'test.cost.recorderCpuCores': 0.05, 'test.cost.gpuPctOverOff': 5 };
    const withoutProcess = { 'test.cost.gpuPctOverOff': 5 };
    assert.equal(compare.judge(withoutProcess, { metrics: compare.statistics([withProcess]) }, 'nvidia').verdict, 'pass');
    assert.equal(compare.judge(withoutProcess, { metrics: compare.statistics([withProcess]) }, 'reverie').verdict, 'fail');
    log('process readings with holes are kept apart, a short sampler is caught');

    // 7c. A pass that finds NVIDIA's overlay switched since the last pass
    // waits; one that finds it as it was, or can't ask, doesn't.
    const overlayFile = path.join(workDir, 'overlay', '.nvidia-overlay.json');
    const said = [];
    const settle = on => runner.settleOverlay(message => said.push(message), overlayFile, 0, async () => on);
    assert.equal(await settle(true), false);
    assert.equal(await settle(true), false);
    assert.equal(said.length, 0, 'no wait with no state kept, or the same state');
    assert.equal(await settle(false), true, 'a wait');
    assert.match(said.join(' '), /switched off since the last pass; waiting 0 s/);
    // Switched back during the wait: another wait, and the new state kept.
    const answers = [true, false, false];
    said.length = 0;
    await runner.settleOverlay(message => said.push(message), overlayFile, 0, async () => answers.shift());
    assert.match(said.join(' '), /switched on since the last pass.*switched off during the wait/);
    assert.equal(JSON.parse(fs.readFileSync(overlayFile, 'utf8')).on, false, 'the state after the waits');
    await settle(null);
    assert.equal(JSON.parse(fs.readFileSync(overlayFile, 'utf8')).on, false, 'a state that could not be read is not kept');
    log("a pass after NVIDIA's overlay was switched waits");

    // 8. Reverie's replay ring and MP4 writers, fed the clean stream.
    if (withPipeline) {
        const out = path.join(workDir, 'reverie');
        fs.mkdirSync(out);
        const cargo = spawnSync('cargo', ['test', '--locked', '--test', 'bench_pipeline', '--', '--ignored', '--nocapture'], {
            cwd: path.resolve(__dirname, '../..'), stdio: 'inherit',
            env: { ...process.env, REVERIE_BENCH_SOURCE: files.clean, REVERIE_BENCH_OUT: out },
        });
        assert.equal(cargo.status, 0, 'cargo test --test bench_pipeline failed');
        const made = JSON.parse(fs.readFileSync(path.join(out, 'pipeline.json'), 'utf8'));
        // The ring was asked for its last `replaySeconds`; the recorder was
        // started and stopped at these source presents.
        const piped = await analyze.analyzeRun(fakeRun(path.join(workDir, 'piped'), {
            seconds,
            events: {
                ...events,
                'record-start': (first + 2 * made.recordFirstFrame) / SOURCE_HZ,
                'record-stop': (first + 2 * made.recordLastFrame) / SOURCE_HZ,
                save: lastTime,
            },
            clips: { replay: path.join(out, 'replay.mp4'), recording: path.join(out, 'recording.mp4') },
        }), sceneData);
        assert.deepEqual(piped.problems, []);
        const p = piped.metrics;
        assert.equal(p['replay.playable'], 1);
        assert.equal(p['recording.playable'], 1);
        assert.equal(p['smooth.repeatPct'], 0);
        assert.equal(p['smooth.onCadencePct'], 100);
        assert.equal(p['smooth.ptsIrregular'], 0);
        near(p['smooth.tsErrorP99Ms'], 0, 0.05, 'Reverie replay timestamp error');
        near(p['sync.lagMeanMs'], c['sync.lagMeanMs'], 2, 'Reverie replay audio lag against its source');
        near(p['recording.lagMeanMs'], c['sync.lagMeanMs'], 2, 'Reverie recording audio lag against its source');
        near(p['replay.tailGapMs'], 0, 200, 'Reverie replay keeps the newest footage');
        assert.ok(p['replay.durationS'] >= made.replaySeconds && p['replay.durationS'] <= made.replaySeconds + 1.05,
            `replay length ${p['replay.durationS']} s for a ${made.replaySeconds} s request`);
        near(p['recording.startLatencyMs'], 0, 1, 'Reverie recording starts on the first frame it was given');
        // The recording was stopped with its sound still `audioLagMs` behind
        // its picture, as a live stop is. Reverie ends a file where its sound
        // ends, so that much video, and no more, is cut.
        assert.ok(p['recording.endGapMs'] >= made.audioLagMs - 30 && p['recording.endGapMs'] <= made.audioLagMs + 10,
            `Reverie recording ends ${p['recording.endGapMs']} ms before its last frame; its sound was ${made.audioLagMs} ms behind`);
        near(p['recording.audioMinusVideoMs'], 0, 25, 'Reverie recording: sound and picture end together');
        // The muxer must not touch the picture: the same frames score the
        // same. The replay is the clip's end, so the frames both have in
        // full are the hard stretch's.
        near(p['hard.psnrY'], c['hard.psnrY'], 0.05, 'Reverie replay PSNR against its source');
        log(`Reverie pipeline: replay ${p['replay.durationS']} s, audio lag ${p['sync.lagMeanMs']} ms, PSNR ${p['quality.psnrY']} dB`);
    }

    if (!keep) fs.rmSync(workDir, { recursive: true, force: true });
    log('passed');
}

module.exports = { selftest, encode, fakeRun };
