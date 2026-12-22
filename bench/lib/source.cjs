'use strict';
// Builds the source player (bench/source/*.cs) with the C# compiler that
// is part of Windows, so nothing has to be installed.

const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = path.resolve(__dirname, '../source');
const files = () => fs.readdirSync(SOURCE).filter(name => name.endsWith('.cs')).sort().map(name => path.join(SOURCE, name));

// One hash over every source file, in name order.
function sha256() {
    const hash = createHash('sha256');
    for (const file of files()) hash.update(path.basename(file)).update(fs.readFileSync(file));
    return hash.digest('hex');
}

function compiler() {
    const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    if (!fs.existsSync(csc)) throw new Error(`The .NET Framework C# compiler is missing: ${csc}`);
    return csc;
}

// Compiles C# files into the program `exe`.
function compile(sources, exe) {
    try {
        execFileSync(compiler(), ['-nologo', '-optimize+', '-platform:x64', '-target:exe', `-out:${exe}`, ...sources],
            { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        throw new Error(`Compiling ${path.basename(exe)} failed:\n${error.stdout || ''}${error.stderr || ''}${error.stdout === undefined ? error.message : ''}`);
    }
}

// Returns the player's path, compiling it when the source changed.
function build(cacheDir) {
    const dir = path.join(cacheDir, `source-${sha256().slice(0, 12)}`);
    const exe = path.join(dir, 'BenchSource.exe');
    if (!fs.existsSync(exe)) {
        fs.mkdirSync(dir, { recursive: true });
        compile(files(), exe);
    }
    return exe;
}

module.exports = { build, compile, sha256 };
