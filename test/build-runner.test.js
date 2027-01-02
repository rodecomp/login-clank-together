import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileUnits, dockerDeadlineMs, outputBase, resolveCompileRunner, run } from '../src/shared/build.js';
import { analyzeCompiled, ownDefinitions, summarizeCheck } from '../src/shared/check.js';
import { unitSettings } from '../src/shared/project.js';
import { writeEditorCompileDb } from '../src/client/ops.js';

const compiler = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pre = args.includes('/P');
const file = args.at(-1).replaceAll('\\\\', '/').split('/').at(-1);
const mode = file.split('.')[0];
const base = path.join(process.cwd(), 'out', file.replaceAll('.', '_'));
fs.appendFileSync(base + '.calls', pre ? 'pre\\n' : 'compile\\n');
fs.writeFileSync(base + (pre ? '.i' : '.obj'), 'partial');
if (mode === 'error') process.exit(2);
if ((!pre && mode === 'compile-timeout') || (pre && mode === 'pre-timeout')) setInterval(() => {}, 1000);
`;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'out'));
  const cl = path.join(dir, 'compiler.cjs');
  fs.writeFileSync(cl, compiler);
  return { dir, cl, project: { toolchain: 'stub', cflags: ['/c'], includeDirs: [], sourceDirs: [] } };
}

test('Docker deadlines scale by work waves, retain floors and explicit overrides', () => {
  const deadline = (unitCount, jobs, timeoutMs = 300_000) => dockerDeadlineMs({ unitCount, jobs, timeoutMs, scaleTimeout: true });
  assert.equal(deadline(1, 2), 300_000);
  assert.equal(deadline(20, 2), 300_000);
  assert.equal(deadline(21, 2), 330_000);
  assert.equal(deadline(21, 4), 300_000);
  assert.equal(deadline(348, 2), 1_200_000);
  assert.equal(deadline(348, 4), 1_200_000);
  assert.equal(deadline(10000, 2, 21_600_000), 21_600_000);
  assert.equal(dockerDeadlineMs({ unitCount: 348, jobs: 2, timeoutMs: 25 }), 25);
});

function mixedProject(project) {
  return { ...project, compile: {
    env: { INCLUDE: 'default headers', ONLY_DEFAULT: '1' },
    shapes: [['/c'], ['-c', '-I${TC}/VC/include', '-I${SRC}/src']],
    units: { 'src/default.cpp': 0, 'hash/legacy.cpp': 1 },
    shapeToolchains: { 1: 'legacy' },
    toolchains: { legacy: { compiler: '${TC}/VC/bin/cl.exe', env: { INCLUDE: '${TC}\\VC\\include;${TC}\\WinSDK\\Include' }, preprocessToStdout: true } },
  } };
}

test('named runner is required for each mapped shape, including inferred units', async (t) => {
  const { dir, cl, project: base } = fixture(t);
  const project = mixedProject(base);
  const file = 'hash/new.cpp';
  const runners = { stub: { type: 'wine', wine: process.execPath, clPath: cl, cache: false, slots: false } };
  assert.equal(unitSettings(project, file).toolchain, 'legacy');
  await assert.rejects(compileUnits({ jobDir: dir, project, units: ['src/default.cpp', file], runners }), /hash\/new\.cpp: no runner configured for toolchain "legacy"/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'out')), [], 'no group starts when another group has no runner');
  const inheritedRunner = Object.create({ legacy: runners.stub });
  assert.throws(() => resolveCompileRunner(inheritedRunner, unitSettings(project, file), file), /no runner configured/);
  project.compile.shapeToolchains[1] = 'not-defined';
  assert.throws(() => unitSettings(project, file), /shape 1 must name a secondary toolchain/);
});

test('named local runner resolves the compiler, source and kit roots for both passes', async (t) => {
  const { dir, cl, project: base } = fixture(t);
  const project = mixedProject(base);
  const kit = path.join(dir, 'named kit');
  const kitBin = path.join(kit, 'VC', 'bin');
  fs.mkdirSync(kitBin, { recursive: true });
  const kitCompiler = path.join(kitBin, 'cl.exe');
  fs.writeFileSync(kitCompiler, `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pre = args.includes('/E');
const output = JSON.stringify({ args, include: process.env.INCLUDE, kit: process.env.TD_TEST_KIT, inherited: process.env.ONLY_DEFAULT });
if (pre) process.stdout.write(output);
else fs.writeFileSync(path.join('out', 'hash_legacy_cpp.obj'), output);
`);
  // Node can execute the script as Wine's first argument, regardless of its extension.
  const file = 'hash/legacy.cpp';
  const settings = unitSettings(project, file);
  assert.equal(resolveCompileRunner({ legacy: { type: 'native', toolchainRoot: kit } }, settings, file).clPath, kitCompiler);
  const host = kit.replace(/\\/g, '/');
  // Wine is only a supported runner with a POSIX host root.
  if (process.platform === 'win32') return;
  const [result] = await compileUnits({ jobDir: dir, project, units: [file], runners: {
    stub: { type: 'native', clPath: cl },
    legacy: { type: 'wine', wine: process.execPath, clPath: cl, toolchainRoot: host, cache: false, slots: false,
      env: { INCLUDE: 'overridden by the shape', TD_TEST_KIT: '${TC}' } },
  } });
  assert.equal(result.ok, true, result.log);
  const root = 'Z:' + host.replace(/\//g, '\\');
  for (const [output, pre] of [[result.obj, false], [result.pre, true]]) {
    const { args, include, kit, inherited } = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(include, `${root}\\VC\\include;${root}\\WinSDK\\Include`);
    assert.equal(kit, root);
    assert.equal(inherited, undefined);
    assert.ok(args.includes(`-I${root}/VC/include`));
    assert.equal(args.includes('-c'), !pre);
    assert.equal(args.includes('/E'), pre);
    assert.equal(args.some((a) => a.startsWith('/Fi')), false);
    assert.ok(args.at(-1).endsWith('\\hash\\legacy.cpp'));
  }
});

test('clangd uses each available kit and does not reuse the default for missing kits', (t) => {
  const { dir, project: base } = fixture(t);
  const project = mixedProject(base);
  project.compile.compiler = '${TC}/default/cl.exe';
  fs.writeFileSync(path.join(dir, '.clangd'), 'CompileFlags:\n  CompilationDatabase: .td\n');
  const root = path.join(dir, 'legacy');
  const clPath = path.join(root, 'VC', 'bin', 'cl.exe');
  fs.mkdirSync(path.dirname(clPath), { recursive: true });
  fs.writeFileSync(clPath, '');
  const ws = { dir, project, config: { runners: {
    stub: { type: 'native', toolchainRoot: path.join(dir, 'default') },
    legacy: { type: 'native', toolchainRoot: root },
  } } };
  const db = () => JSON.parse(fs.readFileSync(writeEditorCompileDb(ws), 'utf8'));
  const [standard, legacy] = db();
  assert.ok(standard.arguments[0].endsWith('/default/default/cl.exe'));
  assert.ok(standard.arguments.includes('/imsvcdefault headers'));
  assert.equal(legacy.arguments[0], clPath.replace(/\\/g, '/'));
  assert.ok(legacy.arguments.includes('/imsvc' + root.replace(/\\/g, '/') + '/WinSDK/Include'));
  assert.ok(!legacy.arguments.includes('/imsvcdefault headers'));
  delete ws.config.runners.legacy;
  assert.deepEqual(db(), [standard]);
});

for (const mode of ['compile-timeout', 'pre-timeout', 'error', 'success']) {
  test(`compiler process: ${mode} never accepts incomplete artifacts`, async (t) => {
    const { dir, cl, project } = fixture(t);
    const file = `${mode}.cpp`;
    // A stub start costs a Node process start, over a second on a loaded Windows host: the deadline
    // leaves room for both passes to start, and a mode that must not time out never comes near it.
    const timeoutMs = mode.endsWith('timeout') ? 5000 : 60_000;
    const [result] = await compileUnits({ jobDir: dir, units: [file], project, timeoutMs,
      runners: { stub: { type: 'wine', wine: process.execPath, clPath: cl, cache: false, slots: false } } });
    assert.equal(result.timedOut, mode.endsWith('timeout'));
    assert.equal(result.ok, mode === 'success');
    const base = path.join(dir, 'out', outputBase(file));
    assert.ok(fs.existsSync(base + '.obj'));
    // The /P pass runs alongside the compile, so both start whatever the compile does.
    assert.deepEqual(fs.readFileSync(base + '.calls', 'utf8').split('\n').filter(Boolean).sort(), ['compile', 'pre']);
    if (!result.ok) {
      assert.equal(result.obj, null);
      assert.equal(result.pre, null);
      assert.equal(result.cod, null);
      const units = analyzeCompiled({ compiled: [result], annotations: [], roots: project, symbols: new Map(), nameIndex: new Map() });
      assert.equal(units[0].timedOut, result.timedOut);
      const summary = summarizeCheck({ units, annotationErrors: [] }, { conflicts: [], unknown: [] });
      assert.equal(summary.units[0].timedOut, result.timedOut);
    }
  });
}

// A unit under compile.json `ltcg`: the stand-in linker writes what it was given, in order.
function ltcgFixture(t, link) {
  const { dir, project: base } = fixture(t);
  const cl = path.join(dir, 'cl.exe');
  const name = `const name = (a) => a.replaceAll('\\\\', '/').split('/').at(-1);
const fs = require('node:fs');
const args = process.argv.slice(2);
const opt = (p) => args.find((a) => a.startsWith(p));
`;
  fs.writeFileSync(cl, `${name}
if (args.includes('/P')) fs.writeFileSync('out/' + name(opt('/Fi')), 'pre');
else {
  if (name(args.at(-1)) === 'broken.cpp') process.exit(2);
  fs.writeFileSync('out/' + name(opt('/Fo')), name(args.at(-1)) + (args.includes('/GL') ? ':GL' : ''));
}
`);
  fs.writeFileSync(path.join(dir, 'link.exe'), name + link);
  const project = { ...base, compile: { env: {}, shapes: [['/c']], units: { 'a.cpp': 0, 'b.cpp': 0, 'broken.cpp': 0 }, ltcg: { 'a.cpp': ['b.cpp'] } } };
  const compile = async (units) => compileUnits({ jobDir: dir, units, project, timeoutMs: 60_000,
    runners: { stub: { type: 'wine', wine: process.execPath, clPath: cl, cache: false, slots: false } } });
  return { project, compile };
}
const writeIobj = `fs.writeFileSync('out/' + name(opt('/LTCGOUT:')), args.filter((a) => a.endsWith('.obj')).map((a) => fs.readFileSync('out/' + name(a), 'utf8')).join(','));`;

test('an ltcg unit is judged by the object its link generates, and depends on its companions', async (t) => {
  const { compile } = ltcgFixture(t, writeIobj);
  const [a, b] = await compile(['a.cpp', 'b.cpp']);
  assert.equal(a.ok, true, a.log);
  assert.equal(fs.readFileSync(a.obj, 'utf8'), 'a.cpp:GL,b.cpp,a_cpp.ltcgrt.cpp');
  assert.ok(a.includes.includes('b.cpp'), 'a changed companion compiles the unit again');
  assert.equal(fs.readFileSync(b.obj, 'utf8'), 'b.cpp', 'the companion itself compiles as always');
  assert.equal(b.ltcg, undefined);
});

test('a companion listed in gl joins the link with /GL, and its own result stays an ordinary compile', async (t) => {
  const { project, compile } = ltcgFixture(t, writeIobj);
  project.compile.gl = ['b.cpp'];
  const [a, b] = await compile(['a.cpp', 'b.cpp']);
  assert.equal(a.ok, true, a.log);
  assert.equal(fs.readFileSync(a.obj, 'utf8'), 'a.cpp:GL,b.cpp:GL,a_cpp.ltcgrt.cpp');
  assert.equal(fs.readFileSync(b.obj, 'utf8'), 'b.cpp');
});

test('ltcgRoots keeps the named functions of an ltcg unit and drops unused ones', async (t) => {
  const writeKept = `fs.writeFileSync('out/' + name(opt('/LTCGOUT:')), args.filter((a) => /^[/](OPT|INCLUDE):/.test(a)).join(' '));`;
  const { project, compile } = ltcgFixture(t, writeKept);
  const kept = async () => fs.readFileSync((await compile(['a.cpp']))[0].obj, 'utf8');
  assert.equal(await kept(), '/OPT:NOREF,NOICF');
  project.compile.ltcgRoots = { 'a.cpp': ['?f@@YAXXZ', '?g@@YAXXZ'] };
  assert.equal(await kept(), '/OPT:REF,NOICF /INCLUDE:?f@@YAXXZ /INCLUDE:?g@@YAXXZ');
});

test('an ltcg unit does not define the functions its /GL companions bring into its object', () => {
  const listing = { procs: [{ symbol: '?own@@YAXXZ' }, { symbol: '?shared@@YAXXZ' }] };
  const unit = { defined: ['?own@@YAXXZ', '?shared@@YAXXZ', '?companion@@YAXXZ'], strong: ['?own@@YAXXZ', '?companion@@YAXXZ'], needed: ['_memcpy'] };
  assert.deepEqual(ownDefinitions(unit, listing), {
    defined: ['?own@@YAXXZ', '?shared@@YAXXZ'],
    strong: ['?own@@YAXXZ'],
    needed: ['_memcpy', '?companion@@YAXXZ'],
  });
});

test('an ltcg unit fails when a companion does not compile or the link generates no object', async (t) => {
  const broken = ltcgFixture(t, writeIobj);
  broken.project.compile.ltcg['a.cpp'] = ['broken.cpp'];
  const silent = ltcgFixture(t, '');
  for (const { compile } of [broken, silent]) {
    const [a] = await compile(['a.cpp']);
    assert.equal(a.ok, false);
    assert.equal(a.obj, null, 'the plain object never stands in for the generated one');
  }
});

// A container that dies before any unit script runs (a full disk, a missing image) leaves no
// unit log: the failure must still say why.
test('Docker failure without unit output reports the container exit code and output', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, project } = fixture(t);
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, `#!/bin/sh\necho 'write /job/out: no space left on device' >&2\nexit 125\n`, { mode: 0o755 });
  const [result] = await compileUnits({ jobDir: dir, units: ['a.cpp'], project, timeoutMs: 2000,
    runners: { stub: { type: 'docker', docker, image: 'stub', jobs: 1 } } });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, false);
  assert.match(result.log, /\[compiler container exited with code 125\]/);
  assert.match(result.log, /no space left on device/);
  assert.match(result.log, /\[unit script did not finish\]/);
});

test('timeout waits for asynchronous cancellation before returning', async () => {
  let cancelled = false;
  const result = await run(process.execPath, ['-e', 'setTimeout(() => {}, 200)'], {
    timeoutMs: 20,
    onTimeout: async () => { await new Promise((resolve) => setTimeout(resolve, 400)); cancelled = true; },
  });
  assert.equal(result.timedOut, true);
  assert.equal(cancelled, true);
});

// Execute the generated POSIX unit scripts with actual stub compiler children. The
// Docker stand-in only supplies the mount/env mapping and process cancellation.
test('Docker keeps completed units but rejects partial outputs after batch cancellation', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, cl, project } = fixture(t);
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const path = require('node:path');
const dir = ${JSON.stringify(dir)};
const pidFile = path.join(dir, 'pid');
if (process.argv[2] === 'kill') {
  process.kill(-Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
  setTimeout(() => { fs.writeFileSync(path.join(dir, 'cancelled'), 'yes'); }, 150);
} else {
  const files = fs.readdirSync(path.join(dir, 'out')).filter(f => f.endsWith('.sh')).sort();
  const script = files.map(f => fs.readFileSync(path.join(dir, 'out', f), 'utf8')
    .replace('. /opt/td/env.sh', '')
    .replaceAll('/job/', dir + '/')
    .replaceAll('td_cl ', JSON.stringify(process.execPath) + ' ' + JSON.stringify(${JSON.stringify(cl)}) + ' '))
    .map(s => '(\\n' + s + '\\n)').join('\\n');
  const child = cp.spawn('sh', ['-c', script], { cwd: dir, detached: true, stdio: 'inherit' });
  fs.writeFileSync(pidFile, String(child.pid));
  child.on('close', code => process.exit(code ?? 1));
}
`, { mode: 0o755 });
  const units = ['a-success.cpp', 'error.cpp', 'pre-timeout.cpp'];
  const results = await compileUnits({ jobDir: dir, units, project, timeoutMs: 2000,
    runners: { stub: { type: 'docker', docker, image: 'stub', jobs: 1 } } });
  assert.equal(fs.readFileSync(path.join(dir, 'cancelled'), 'utf8'), 'yes');
  assert.equal(results[0].ok, true);
  assert.equal(results[0].timedOut, false);
  assert.equal(results[1].ok, false);
  assert.equal(results[1].timedOut, false);
  assert.equal(results[1].obj, null);
  assert.equal(results[2].ok, false);
  assert.equal(results[2].timedOut, true);
  assert.equal(results[2].obj, null);
  assert.equal(results[2].pre, null);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'pre-timeout_cpp.obj')));
  assert.ok(fs.existsSync(path.join(dir, 'out', 'pre-timeout_cpp.i')));
});
