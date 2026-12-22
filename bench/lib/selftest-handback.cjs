'use strict';
// The self-test's checks that a run can't end quietly with the owner's
// Reverie off.
//
// Everywhere: how a start is judged (recorders.startReverie), and what a run
// says when the PC was not handed back (run.session, run.notPutBack), on a
// pretend PC. On Windows also the real start, of a stand-in for Reverie: from
// inside a job object that forbids breaking away and ends everything in it,
// it must outlive that job. An ordinary child, started beside it, must not.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const nvidia = require('./nvidia.cjs');
const recorders = require('./recorders.cjs');
const runner = require('./run.cjs');
const source = require('./source.cjs');
const { sleep, waitFor, alive } = require('./tools.cjs');

// A PC on which each start behaves as `starts` says, in order, the last one
// for good: how long the process lives in ms, or an error. `list` is asked
// which Reveries run, given the time and the number of starts so far.
function pretendPc(starts, list = () => []) {
    let now = 0;
    let made = 0;
    const ends = new Map();
    return {
        get started() { return made; },
        start() {
            const what = starts[Math.min(made++, starts.length - 1)];
            if (what instanceof Error) throw what;
            ends.set(100 + made, now + what);
            return 100 + made;
        },
        alive: pid => (ends.get(pid) || 0) > now,
        list: () => list(now, made).map(pid => ({ pid, path: 'reverie.exe' })),
        sleep: async ms => { now += ms; },
    };
}

async function checkStarts() {
    const stays = pretendPc([Infinity]);
    assert.equal(await recorders.startReverie('reverie.exe', stays), 101);
    assert.equal(stays.started, 1, 'one that stays up is started once');
    assert.equal(await recorders.startReverie('reverie.exe', pretendPc([500, Infinity])), 102, 'one that found the lock held is started again');
    assert.equal(await recorders.startReverie('reverie.exe', pretendPc([4000, Infinity])), 102, 'one that dies after the first look is noticed');
    assert.equal(await recorders.startReverie('reverie.exe', pretendPc([new Error('busy'), Infinity])), 102, 'a start that failed is tried again');
    const unsure = pretendPc([new Error('timed out')], (now, made) => (made ? [7] : []));
    assert.equal(await recorders.startReverie('reverie.exe', unsure), 7, 'one that started although the start reported an error');
    assert.equal(unsure.started, 1);
    const dies = pretendPc([500]);
    await assert.rejects(recorders.startReverie('reverie.exe', dies), /Reverie is not running: reverie\.exe .*exited soon after each start.*Start it by hand/);
    assert.equal(dies.started, 5);
    await assert.rejects(recorders.startReverie('reverie.exe', pretendPc([new Error('answered 9|')])), /Reverie is not running.*answered 9\|.*Start it by hand/);
    // Another copy took over, as after an update: that one counts. A Reverie
    // that was there before the start doesn't: it isn't the owner's.
    assert.equal(await recorders.startReverie('reverie.exe', pretendPc([1000], (now, made) => (made ? [7] : []))), 7, 'a copy that took over');
    await assert.rejects(recorders.startReverie('reverie.exe', pretendPc([1000], () => [7])), /not running/, 'a Reverie from before the start');
    const mute = pretendPc([Infinity], () => { throw new Error('no answer'); });
    assert.equal(await recorders.startReverie('reverie.exe', mute), 101, 'a PC that cannot list its Reveries');
    const mutedFirst = pretendPc([1000], (now, made) => { if (!made) throw new Error('no answer'); return [7]; });
    await assert.rejects(recorders.startReverie('reverie.exe', mutedFirst), /not running/, 'a Reverie that may have been there before the start');
}

// A whole session with the PC's answers replaced: `pc` overrides them.
// Resolves with what happened, in order, and what the run would say.
async function pretendSession(pc, body = async () => { }) {
    const happened = [];
    const answers = {
        runningGleans: () => [],
        runningReveries: () => [{ pid: 2 ** 30, path: 'C:\\r\\reverie.exe' }], // no such process
        ownerRecording: () => false,
        closeReverie: async () => { happened.push('close'); },
        startReverie: async exe => { happened.push(`start ${exe}`); return 1; },
        ...pc,
    };
    const was = { recorders: { ...recorders }, nvidia: { ...nvidia } };
    Object.assign(recorders, answers);
    Object.assign(nvidia, { instantReplayEnabled: async () => false, encoderSessions: () => 0 });
    const ctx = {};
    let error = null;
    try {
        await runner.session(ctx, { force: true, recorder: 'reverie' }, () => { }, async () => { happened.push('measure'); await body(); })
            .catch(thrown => { error = thrown; });
        return { happened, error, problems: runner.notPutBack(ctx) };
    } finally {
        Object.assign(recorders, was.recorders);
        Object.assign(nvidia, was.nvidia);
    }
}

async function checkSessions() {
    const restarted = ['close', 'measure', 'start C:\\r\\reverie.exe'];
    const good = await pretendSession({});
    assert.deepEqual([good.happened, good.error, good.problems], [restarted, null, []]);

    const failing = await pretendSession({ startReverie: async () => { throw new Error('Reverie is not running: x'); } });
    assert.equal(failing.error, null, 'the measurements are kept');
    assert.deepEqual(failing.problems, ['Reverie is not running: x']);

    const broken = await pretendSession({}, async () => { throw new Error('the source failed'); });
    assert.deepEqual([broken.happened, broken.error.message, broken.problems], [restarted, 'the source failed', []], 'a failed run hands back too');

    // It was handed back, and stopped while the clips were scored.
    let asked = 0;
    const gone = await pretendSession({ runningReveries: () => (asked++ ? [] : [{ pid: 2 ** 30, path: 'C:\\r\\reverie.exe' }]) });
    assert.equal(gone.problems.length, 1);
    assert.match(gone.problems[0], /Reverie is not running: C:\\r\\reverie\.exe .*Start it by hand/);

    // One that exits only after the wait for it has run out is started again.
    const slow = async () => { throw new Error('did not exit'); };
    const late = await pretendSession({ closeReverie: slow });
    assert.deepEqual([late.happened, late.error.message, late.problems], [['start C:\\r\\reverie.exe'], 'did not exit', []]);

    // Nothing was running, so nothing is started or missed.
    const none = await pretendSession({ runningReveries: () => [] });
    assert.deepEqual([none.happened, none.problems], [['measure'], []]);
}

// The real start, on Windows.
async function checkOutlives(workDir, log) {
    const job = path.join(workDir, 'Job.exe');
    source.compile([path.resolve(__dirname, '../selftest/Job.cs')], job);
    // A folder with everything a path may hold that a command line trips on.
    const folder = path.join(workDir, "it's 100% (é) & more");
    fs.mkdirSync(folder);
    const handedBack = path.join(folder, 'HandedBack.exe');
    const child = path.join(folder, 'Child.exe');
    for (const exe of [handedBack, child]) fs.copyFileSync(job, exe);
    const caller = path.join(workDir, 'caller.cjs');
    const answer = path.join(workDir, 'caller.json');
    fs.writeFileSync(caller, `
        const child = require('node:child_process').spawn(${JSON.stringify(child)}, [], { detached: true, stdio: 'ignore' });
        child.unref();
        const say = said => require('node:fs').writeFileSync(${JSON.stringify(answer)}, JSON.stringify({ child: child.pid, ...said }));
        require(${JSON.stringify(path.join(__dirname, 'recorders.cjs'))}).startReverie(${JSON.stringify(handedBack)})
            .then(pid => say({ pid, childAlive: child.exitCode === null }), error => say({ error: error.message }));
    `);
    const session = spawnSync(job, [process.execPath, caller], { encoding: 'utf8', windowsHide: true, timeout: 180000 });
    assert.ok(fs.existsSync(answer), `the session did not finish: ${session.error || session.stderr}`);
    const said = JSON.parse(fs.readFileSync(answer, 'utf8'));
    // How a stand-in was started, as it wrote it down; null if it never ran.
    const how = exe => (fs.existsSync(`${exe}.txt`) ? Object.fromEntries(fs.readFileSync(`${exe}.txt`, 'utf8').trim().split(/\r?\n/)
        .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) : null);
    try {
        assert.equal(said.error, undefined);
        assert.ok(said.childAlive, 'the ordinary child ran until the session closed');
        // The session has closed. The ordinary child going with it shows that
        // the job was one that would have ended Reverie.
        await waitFor(() => !alive(said.child), 10, 'the ordinary child to be ended with the session');
        await sleep(2000);
        assert.ok(alive(said.pid), 'the Reverie handed back must outlive the session');
        const it = how(handedBack);
        assert.equal(Number(it.pid), said.pid, 'the process reported is the one that was started');
        assert.equal(how(child).inJob, 'True');
        assert.equal(it.inJob, 'False', 'it is in no job at all, the management service\'s included');
        assert.equal(it.session, how(child).session, 'it is on the same desktop');
        assert.equal(it.priority, 'Normal');
        assert.equal(it.folder.toLowerCase(), folder.toLowerCase(), 'it starts in its own folder');
        // Reverie finds its settings, log and clips through these.
        for (const name of ['APPDATA', 'LOCALAPPDATA']) assert.equal(it[name].toLowerCase(), process.env[name].toLowerCase(), name);
        assert.equal(it.marker, '', 'nothing of the benchmark is in its environment');
        log(`a Reverie handed back outlives the session it was started from (in Windows session ${it.session})`);
    } finally {
        // Only the stand-ins: a start that failed may report a real Reverie.
        for (const pid of [handedBack, child].map(exe => Number((how(exe) || {}).pid))) {
            if (!pid || !alive(pid)) continue;
            process.kill(pid);
            await waitFor(() => !alive(pid), 10, `process ${pid} to end`);
        }
    }
}

async function check(workDir, log) {
    await checkStarts();
    await checkSessions();
    log('a Reverie that is not running after a run is noticed and reported');
    if (process.platform === 'win32') await checkOutlives(workDir, log);
}

module.exports = { check };
