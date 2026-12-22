#!/usr/bin/env node
'use strict';
// Reverie's benchmark. See bench/README.md.
//
//   node bench/bench.cjs run        measure a Reverie and compare it with the baseline
//   node bench/bench.cjs baseline   a new baseline, and its noise, from passes already run
//   node bench/bench.cjs compare    judge a saved result against a baseline again
//   node bench/bench.cjs analyze    score a captured pass again
//   node bench/bench.cjs table      results side by side, for comparing settings
//   node bench/bench.cjs selftest   check the measuring itself; needs no GPU
//
// This file reads the command line, hands the work to lib/ and prints.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const analyze = require('./lib/analyze.cjs');
const compare = require('./lib/compare.cjs');
const recorders = require('./lib/recorders.cjs');
const run = require('./lib/run.cjs');
const scene = require('./lib/scene.cjs');
const { Refusal } = require('./lib/refusal.cjs');
const { selftest } = require('./lib/selftest.cjs');

const BENCH = __dirname;
const CACHE = path.join(BENCH, '.cache');

const USAGE = `Reverie benchmark

  node bench/bench.cjs run [options]         One pass, compared with the baseline.
  node bench/bench.cjs baseline --from <folders...>
                                             Passes of one build, already run: writes the
                                             baseline and how far the passes disagreed.
  node bench/bench.cjs compare <result.json> Judge a saved result again.
  node bench/bench.cjs analyze <pass folder> Score a captured pass again (clips kept).
  node bench/bench.cjs table <folders...>    Results side by side: bit rate and quality
                                             in the easy and the hard stretch.
  node bench/bench.cjs selftest [--pipeline] Check the analysis on software-encoded clips;
                                             --pipeline adds Reverie's own ring and writers.

Options for run:
  --reverie <reverie.exe>  The build to measure (default: the Reverie that is running).
  --recorder <name>     reverie (default), nvidia (Instant Replay) or off.
  --suite <name>        standard (default: a 240 fps source) or pace120 (a 120 fps
                        source). Either is about 90 seconds on screen.
  --label <text>        Name for the result folder.
  --bitrate <mbps>      The recorder's bit rate setting (default 150).
  --set <key>=<value>   Any other reverie.toml setting for the recorder under test,
                        e.g. --set video.rate_control=quality --set video.quality=28.
                        Repeat it for more.
  --replay-only         The short pass for comparing settings: no recording-off run
                        and no start/stop recording. About 45 seconds on screen.
  --baseline <file>     Baseline to compare with or write
                        (default: bench/baselines/<this PC>.json).
  --no-compare          Measure, don't judge.
  --keep-clips          Keep the recorded clips (about 0.6 GB a pass).
  --pause-nvidia        Switch NVIDIA Instant Replay off for the run, and back on after.
  --force               Run even though the PC looks in use.
  --hz <n>              The display's refresh rate (default 240).
  --gpu <n>             nvidia-smi index of the card (default 0).

Exit code: 0 nothing got worse, 1 a regression or a hard limit, 2 the run can't be
trusted or was not compared (no baseline, or one that doesn't match), 3 the
benchmark declined to start, 4 Reverie (or Instant Replay) could not be put back
or is no longer running: start it by hand. 4 outranks the others.
`;

// Switches. Every other option takes a value.
const FLAGS = new Set(['no-compare', 'keep-clips', 'pause-nvidia', 'force', 'replay-only', 'pipeline', 'keep', 'help']);

function parse(argv) {
    const options = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith('--')) {
            options._.push(arg);
            continue;
        }
        const name = arg.slice(2);
        const key = name.replace(/-(.)/g, (_, letter) => letter.toUpperCase());
        const value = () => {
            if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Refusal(`--${name} needs a value`);
            return argv[++i];
        };
        if (FLAGS.has(name)) {
            options[key] = true;
        } else if (name === 'set') {
            (options.set = options.set || []).push(value());
        } else if (name === 'from') {
            options.from = [value()];
            while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) options.from.push(argv[++i]);
        } else {
            options[key] = value();
        }
    }
    return options;
}

const log = message => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${message}`);

function stamp() {
    const now = new Date();
    const two = n => String(n).padStart(2, '0');
    return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

const resultsDir = label => path.join(BENCH, 'results', `${stamp()}-${label}`);
const baselineFile = options => path.resolve(options.baseline || path.join(BENCH, 'baselines', `${os.hostname().toLowerCase()}.json`));

// Judges a result, writes its report and returns the exit code.
function report(result, dir, options) {
    const file = baselineFile(options);
    const stored = options.noCompare || !fs.existsSync(file) ? null : JSON.parse(fs.readFileSync(file, 'utf8'));
    const { verdict, notes, baseline, comparable, headline } = compare.assess(result, stored, path.relative(process.cwd(), file));
    if (!stored && !options.noCompare) notes.push(`not compared: there is no baseline at ${path.relative(process.cwd(), file)} (take one with "baseline")`);
    fs.writeFileSync(path.join(dir, 'report.md'), compare.markdown({ ...result, notes }, verdict, baseline) + '\n');
    fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify({ verdict: verdict.verdict, summary: verdict.summary, missing: verdict.missing, baseline: baseline ? file : null, notes, rows: verdict.rows }, null, 2) + '\n');

    console.log('');
    const s = verdict.summary;
    console.log(`${headline}: ${s.regression} worse, ${s.changed} changed, ${s.gate} over a hard limit, ${s.improvement} better, ${s.ok} within noise`);
    for (const note of notes) console.log(`  note: ${note}`);
    for (const row of verdict.rows) {
        if (!['gate', 'regression', 'changed', 'improvement'].includes(row.verdict)) continue;
        const was = row.baseline === null ? '' : ` (baseline ${compare.format(row.baseline)}, tolerance ${compare.format(row.tolerance)})`;
        console.log(`  ${row.verdict.padEnd(11)} ${row.key} = ${compare.format(row.value)} ${row.unit}${was}`);
    }
    for (const key of verdict.missing) console.log(`  missing     ${key}`);
    console.log(`Report: ${path.join(dir, 'report.md')}`);
    if (!result.valid || !comparable) return 2;
    if (verdict.verdict === 'fail') return 1;
    // Nothing was compared, and the caller did not ask for that.
    return verdict.verdict === 'no-baseline' && !options.noCompare ? 2 : 0;
}

// What a live command was asked to do, checked.
function liveOptions(options, label) {
    // The option's name before the rename. Refused, so a saved command can't
    // measure whichever Reverie is running instead of the exe it names.
    if (options.glean !== undefined) throw new Refusal('--glean is now --reverie <path to reverie.exe>');
    const suite = options.suite || 'standard';
    if (!run.SUITES[suite]) throw new Refusal(`Unknown suite "${suite}" (${Object.keys(run.SUITES).join(' or ')})`);
    const recorder = options.recorder || 'reverie';
    if (!recorders.KINDS.includes(recorder)) throw new Refusal(`Unknown recorder "${recorder}" (${recorders.KINDS.join(', ')})`);
    // Settings for the recorder under test, as reverie.toml keys.
    const overrides = {};
    for (const entry of options.set || []) {
        const at = entry.indexOf('=');
        if (at < 1) throw new Refusal(`--set takes <table>.<key>=<value>, got "${entry}"`);
        const text = entry.slice(at + 1);
        overrides[entry.slice(0, at)] = /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text === 'true' ? true : text === 'false' ? false : text;
    }
    if (options.bitrate !== undefined) {
        if (!/^\d+$/.test(options.bitrate)) throw new Refusal('--bitrate takes a whole number of Mbps');
        overrides['video.bitrate_mbps'] = Number(options.bitrate);
    }
    const replayOnly = Boolean(options.replayOnly);
    if (replayOnly && recorder === 'off') throw new Refusal('--replay-only needs a recorder');
    return {
        overrides, replayOnly, ownSettings: replayOnly || Object.keys(overrides).length > 0,
        suite, recorder, label: options.label || label, reverie: options.reverie, force: Boolean(options.force), pauseNvidia: Boolean(options.pauseNvidia),
        keepClips: Boolean(options.keepClips), gpu: Number(options.gpu || 0), hz: Number(options.hz || 240), nvidiaFolder: options.nvidiaFolder,
    };
}

function begin(live) {
    const ctx = run.prepare(live);
    run.assertFree(ctx, live);
    return ctx;
}

async function commandRun(options) {
    const live = liveOptions(options, 'run');
    if (live.ownSettings && !options.baseline && !options.noCompare) {
        log('this run uses its own settings, so it is measured and not compared with the baseline');
        options.noCompare = true;
    }
    // Before anything else: the wait is 3 minutes, and by its end the PC may
    // be in use again, or the recorder's exe replaced.
    await run.settleOverlay(log);
    const ctx = begin(live);
    const dir = resultsDir(live.label);
    log(`measuring ${ctx.target.path || 'no recorder'}; results in ${dir}`);
    let code;
    try {
        await run.session(ctx, live, log, () => run.capture(ctx, dir, live, log));
        const result = await analyze.score(dir, ctx.sceneData, live, log);
        code = report(result, dir, options);
    } catch (error) {
        code = failed(error);
    }
    // Last, so that it isn't lost above a page of results.
    const problems = run.notPutBack(ctx);
    for (const problem of problems) console.error(`\nNOT PUT BACK: ${problem}`);
    return problems.length ? run.NOT_PUT_BACK : code;
}

function writeBaseline(results, dir, options) {
    const { baseline, noise, left } = compare.baselineOf(results);
    for (const warning of baseline.matrixWarnings) log(`baseline: ${warning}`);
    for (const result of left) log(`left out: ${result.label} (${[...result.notes, ...(result.covered || [])].join('; ')})`);
    fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(baseline, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'noise.md'), noise);
    const file = baselineFile(options);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(dir, 'baseline.json'), file);
    fs.copyFileSync(path.join(dir, 'noise.md'), file.replace(/\.json$/, '') + '.noise.md');
    log(`baseline of ${baseline.runs} passes written to ${file}`);
    log(`noise table: ${file.replace(/\.json$/, '')}.noise.md`);
    return 0;
}

// A baseline is built from passes already run, one command each, so that
// taking one never holds the screen for longer than a single pass does.
function commandBaseline(options) {
    if (!options.from) throw new Refusal('baseline needs --from <result folders>: run passes with "run --no-compare" first, one at a time.');
    const results = options.from.map(readResult);
    const own = results.some(result => result.replayOnly || JSON.stringify(result.profile) !== JSON.stringify(recorders.PROFILE));
    if (own && !options.baseline) throw new Refusal('A baseline on settings of its own needs a file of its own: add --baseline <file>.');
    const dir = resultsDir(options.label || 'baseline');
    fs.mkdirSync(dir, { recursive: true });
    return writeBaseline(results, dir, options);
}

// A result from its folder or its result.json.
function readResult(entry) {
    const file = path.resolve(entry);
    return JSON.parse(fs.readFileSync(fs.statSync(file).isDirectory() ? path.join(file, 'result.json') : file, 'utf8'));
}

function commandCompare(options) {
    if (!options._.length) throw new Refusal('compare needs a result.json or its folder');
    const file = path.resolve(options._[0]);
    return report(readResult(file), fs.statSync(file).isDirectory() ? file : path.dirname(file), options);
}

async function commandAnalyze(options) {
    if (!options._.length) throw new Refusal('analyze needs a pass folder');
    const dir = path.resolve(options._[0]);
    const result = await analyze.score(dir, scene.load(CACHE).scene, { keepClips: true }, log);
    return report(result, dir, options);
}

function commandTable(options) {
    if (!options._.length) throw new Refusal('table needs one or more result folders');
    console.log(compare.table(options._.map(readResult)));
    return 0;
}

async function commandSelftest(options) {
    await selftest({ workDir: path.join(CACHE, 'selftest'), cacheDir: CACHE, withPipeline: Boolean(options.pipeline), keep: Boolean(options.keep) });
    return 0;
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const options = parse(rest);
    if (!command || command === 'help' || options.help) {
        console.log(USAGE);
        return 0;
    }
    switch (command) {
        case 'run': return commandRun(options);
        case 'baseline': return commandBaseline(options);
        case 'compare': return commandCompare(options);
        case 'analyze': return commandAnalyze(options);
        case 'table': return commandTable(options);
        case 'selftest': return commandSelftest(options);
        default:
            console.error(`Unknown command "${command}"\n\n${USAGE}`);
            return 3;
    }
}

// Says why a command failed and returns its exit code.
function failed(error) {
    const refused = error instanceof Refusal;
    console.error(!refused ? error.stack || error.message : /^Stopped/.test(error.message) ? error.message : `Not started: ${error.message}`);
    return refused ? 3 : 2;
}

main().catch(failed).then(code => { process.exitCode = code; });
