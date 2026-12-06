#!/usr/bin/env node
//
// Compiles every {{< fuse >}} block in content/ against the real Fuse
// toolchain, so a snippet can't silently rot when the language moves.
//
// Snippets with a `main` are built and run and their stdout compared against
// EXPECTATIONS below; declaration-only fragments get a stub `main` appended
// and are type-checked (the compiler rejects a program without one).
//
//   node scripts/verify-examples.js                      # everything
//   node scripts/verify-examples.js --check-only         # skip the run stage
//   node scripts/verify-examples.js --only overview.md#12
//   node scripts/verify-examples.js --highlight-check    # no compiler needed
//
// Requires the toolchain env: `source ~/.local/share/fuse/env`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Expected output, keyed by "<content file>#<1-based block ordinal>".
//
// A block is classified automatically: one that declares `main` is built and
// run, one that doesn't is type-checked with a stub `main` appended. This
// table adds the assertion that a run actually produced the right bytes.
// Without it a snippet that compiles but prints nothing still passes.
//
// Keyed by position rather than by content hash on purpose: a hash key would
// stop matching the moment a snippet is edited, silently dropping the
// assertion on exactly the block that just changed. The trade-off is that
// inserting a block shifts later ordinals, so a key matching no block is a
// hard error rather than a skip.
//
//   expect:   exact stdout, compared byte for byte, since trailing newlines
//             are part of what the docs teach
//   mode:     force 'run' or 'check' against the automatic classification
//   args:     forwarded to the program by `fuse run`
//   exitCode: expected process exit status (default 0)
// ---------------------------------------------------------------------------
const EXPECTATIONS = {
  '_index.md#1': { expect: '12' },

  'getting-started.md#1': { expect: 'Hello from Fuse!\n' },
  'getting-started.md#2': { expect: 'value: 3\nnothing\n' },

  'overview.md#1': { expect: 'Hello, World!\n' },
  'overview.md#2': { expect: 'Hello, Fuse!\n' },
  'overview.md#5': { expect: 'Hello World' },
  'overview.md#13': { expect: '8' },
  'overview.md#14': { expect: '89' },
  'overview.md#15': { expect: '6 and 11' },
  'overview.md#16': { expect: 'two' },
  'overview.md#17': { expect: 'has value: 42' },
  'overview.md#18': { expect: 'found: 10\n' },
  'overview.md#19': { expect: '10 fuse' },
  'overview.md#21': { expect: '(3, 4)\n' },
  'overview.md#22': { expect: 'Hello, Rex!\n' },
  'overview.md#23': { expect: '42\n' },
  'overview.md#24': { expect: 'Breaking news! elon: work!\n' },
  'overview.md#25': { expect: '5' },
  'overview.md#26': { expect: 'something and nothing\n' },
  'overview.md#28': { expect: '9' },
  'overview.md#29': { expect: 'width: 42\n' },
  'overview.md#30': { expect: '6' },
  'overview.md#31': { expect: '42' },
  'overview.md#32': { expect: '24 30' },
  'overview.md#33': { expect: 'fuse' },
  'overview.md#34': { expect: '3, 2, 1, ' },
  'overview.md#35': { expect: '4 8' },
  'overview.md#36': { expect: '7' },
  'overview.md#37': { expect: '5\n' },
  'overview.md#38': { expect: '24' },
  'overview.md#39': { expect: '6\n' },
  'overview.md#40': { expect: 'ok: 5\nerror: 5 is odd\n' },
  'overview.md#41': { expect: 'Hello, World!\n' },
  'overview.md#42': { expect: 'Hello from Fuse!\n' },
  'overview.md#43': { expect: 'Hello, World!\n', args: ['World'] },
};

// Appended to fragments that declare types or traits but no entry point.
const STUB_MAIN = '\n\nfun main() -> i32\n    0\n';

const REQUIRED_ENV = [
  'FUSE_STDLIB',
  'FUSE_RUNTIME',
  'GRIN_CC',
  'GRIN_OPT',
  'GRIN_LLC',
  'GC_INCLUDE',
  'GC_LIB',
];

const BLOCK_TIMEOUT_MS = 180_000;

const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'content');

// ---------------------------------------------------------------------------
// Block extraction, kept byte-identical to scripts/highlight.js.
//
// Duplicated rather than imported: highlight.js does its work at import time
// and sits on the deploy critical path, so it is not safe to require(). If the
// regex or the trim below changes there, change it here too.
// ---------------------------------------------------------------------------
function extractFuseBlocks(content) {
  const blocks = [];
  const re = /\{\{<\s*fuse\s*>\}\}([\s\S]*?)\{\{<\s*\/fuse\s*>\}\}/g;
  let match;
  while ((match = re.exec(content)) !== null) {
    blocks.push({ code: match[1], index: match.index });
  }
  return blocks;
}

function walkDir(dir, ext) {
  let results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(walkDir(full, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function collectBlocks() {
  const collected = [];
  for (const file of walkDir(CONTENT_DIR, '.md').sort()) {
    const rel = path.relative(CONTENT_DIR, file);
    const content = fs.readFileSync(file, 'utf8');
    extractFuseBlocks(content).forEach((block, i) => {
      // Same trim Hugo's shortcode applies before hashing.
      const code = block.code.replace(/^\n/, '').replace(/\n$/, '');
      collected.push({
        key: `${rel}#${i + 1}`,
        file: rel,
        absFile: file,
        ordinal: i + 1,
        line: content.slice(0, block.index).split('\n').length,
        code,
        hash: md5(code),
      });
    });
  }
  return collected;
}

// ---------------------------------------------------------------------------
// Preconditions
// ---------------------------------------------------------------------------
function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(2);
}

function checkEnvironment() {
  const version = spawnSync('fuse', ['--version'], { encoding: 'utf8' });
  if (version.error) {
    fail("`fuse` not found on PATH. Run: source ~/.local/share/fuse/env");
  }

  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length) {
    fail(
      `missing toolchain environment: ${missing.join(', ')}\n` +
        '       Run: source ~/.local/share/fuse/env'
    );
  }
  if (!fs.existsSync(process.env.FUSE_STDLIB)) {
    fail(`FUSE_STDLIB does not exist: ${process.env.FUSE_STDLIB}`);
  }

  // Feature-detect rather than parse --version: the version string has lagged
  // behind the actual release before. v0.4.2 builds an extensionless binary
  // and prints `check` output to stdout instead of writing a file.
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-probe-'));
  try {
    fs.writeFileSync(path.join(probeDir, 'probe.fuse'), 'fun main() -> i32\n    0\n');
    const build = spawnSync('fuse', ['build', 'probe.fuse'], {
      cwd: probeDir,
      encoding: 'utf8',
    });
    if (build.status !== 0) {
      fail(`toolchain probe failed to build:\n${build.stdout}${build.stderr}`);
    }
    if (fs.existsSync(path.join(probeDir, 'probe.out'))) {
      fail(
        'toolchain predates v0.4.2 (`fuse build` still emits a .out file).\n' +
          '       Refresh it: sh /root/fuse/gh-pages/fuseup -y'
      );
    }
    if (!fs.existsSync(path.join(probeDir, 'probe'))) {
      fail('toolchain probe produced no executable');
    }
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }

  return version.stdout.trim();
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------
function exec(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, timeout: BLOCK_TIMEOUT_MS });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => resolve({ status: -1, stdout, stderr: String(err) }));
    child.on('close', (status, signal) =>
      resolve({
        status,
        signal,
        stdout,
        stderr: signal ? `${stderr}\n[killed by ${signal} after ${BLOCK_TIMEOUT_MS}ms]` : stderr,
      })
    );
  });
}

async function verifyBlock(block, tmpRoot, checkOnly) {
  const spec = EXPECTATIONS[block.key] || {};
  const hasMain = /^fun\s+main\s*\(/m.test(block.code);
  const mode = checkOnly ? 'check' : spec.mode || (hasMain ? 'run' : 'check');

  // Each block gets its own directory: `fuse build` drops a .output/ tree of
  // GRIN dumps into the working directory, which parallel jobs would clobber.
  const dir = path.join(tmpRoot, block.key.replace(/[^\w]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, 'snippet.fuse');
  fs.writeFileSync(source, hasMain ? block.code : block.code + STUB_MAIN);

  const label = hasMain ? mode : `${mode} (stub main)`;

  if (mode === 'check') {
    const r = await exec('fuse', ['check', 'snippet.fuse'], { cwd: dir });
    if (r.status !== 0) {
      // On success stdout is the type representation of the whole stdlib,
      // thousands of lines of noise. Only worth showing when it failed.
      return { block, label, ok: false, detail: tail(r.stdout + r.stderr) };
    }
    return { block, label, ok: true, detail: '' };
  }

  const r = await exec('fuse', ['run', 'snippet.fuse', ...(spec.args || [])], { cwd: dir });
  const wantExit = spec.exitCode ?? 0;
  if (r.status !== wantExit) {
    return {
      block,
      label,
      ok: false,
      detail: `exit ${r.status}, expected ${wantExit}\n${tail(r.stdout + r.stderr)}`,
    };
  }
  if (spec.expect !== undefined && r.stdout !== spec.expect) {
    return {
      block,
      label,
      ok: false,
      detail: `stdout ${JSON.stringify(r.stdout)}\n  expected ${JSON.stringify(spec.expect)}`,
    };
  }
  return {
    block,
    label,
    ok: true,
    // Surfacing the real output makes the "compiles but prints nothing" class
    // of failure visible even before an expectation is written for a block.
    detail: spec.expect === undefined ? `output ${JSON.stringify(r.stdout)}` : '',
  };
}

function tail(text, lines = 40) {
  const all = text.trimEnd().split('\n');
  return all.slice(-lines).map((l) => '  ' + l).join('\n');
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) {
        results[i] = await worker(items[i]);
      }
    })
  );
  return results;
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------
function highlightCheck(blocks) {
  const dataPath = path.join(ROOT, 'data', 'highlights.json');
  if (!fs.existsSync(dataPath)) {
    fail('data/highlights.json is missing. Run: npm run highlight');
  }
  const highlights = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

  const missing = blocks.filter((b) => !(b.hash in highlights));
  for (const b of missing) {
    console.log(`FAIL  ${b.file}:${b.line}  ${b.key}  no entry for ${b.hash}`);
  }

  const used = new Set(blocks.map((b) => b.hash));
  const stale = Object.keys(highlights).filter((h) => !used.has(h));

  console.log(
    `\n${blocks.length - missing.length}/${blocks.length} blocks highlighted` +
      (stale.length ? `, ${stale.length} stale entries` : '')
  );
  if (missing.length || stale.length) {
    console.log('Run: npm run highlight');
    process.exit(1);
  }
}

async function compileCheck(blocks, opts) {
  const version = checkEnvironment();
  console.log(`fuse ${version} · ${blocks.length} blocks · ${opts.jobs} jobs\n`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-verify-'));
  let results;
  try {
    results = await runPool(blocks, opts.jobs, (b) =>
      verifyBlock(b, tmpRoot, opts.checkOnly)
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const width = Math.max(...results.map((r) => r.block.key.length));
  for (const r of results) {
    const loc = `${r.block.file}:${r.block.line}`.padEnd(22);
    console.log(
      `${r.ok ? 'PASS' : 'FAIL'}  ${loc}  ${r.block.key.padEnd(width)}  ${r.label}` +
        (r.ok && r.detail ? `  ${r.detail}` : '')
    );
    if (!r.ok) console.log(r.detail);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    checkOnly: false,
    highlightOnly: false,
    only: null,
    jobs: Math.max(1, Math.floor(os.cpus().length / 2)),
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--check-only':
        opts.checkOnly = true;
        break;
      case '--highlight-check':
        opts.highlightOnly = true;
        break;
      case '--only':
        opts.only = argv[++i];
        break;
      case '--jobs':
        opts.jobs = Math.max(1, parseInt(argv[++i], 10));
        break;
      default:
        fail(`unknown option: ${argv[i]}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const all = collectBlocks();

  // An expectation that matches nothing means the block ordinals drifted.
  // Silently skipping it would leave a snippet unverified.
  const keys = new Set(all.map((b) => b.key));
  const orphans = Object.keys(EXPECTATIONS).filter((k) => !keys.has(k));
  if (orphans.length) {
    fail(`EXPECTATIONS keys match no block: ${orphans.join(', ')}`);
  }

  if (opts.highlightOnly) return highlightCheck(all);

  const blocks = opts.only ? all.filter((b) => b.key.includes(opts.only)) : all;
  if (!blocks.length) fail(`--only ${opts.only} matched no block`);

  await compileCheck(blocks, opts);
}

main();
