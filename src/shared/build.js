// Compiles translation units with the pinned MSVC toolchain.
//
// Runners:
//   docker  cl.exe under Wine inside a locked-down container (required on the server)
//   wine    cl.exe under a local Wine install (Linux contributors, no isolation)
//   native  cl.exe on Windows (contributors only, no isolation)

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { unitSettings } from './project.js';
import { CompileCache, compilerId, treeListHash } from './compile-cache.js';
import { acquireSlot } from './slots.js';

export function outputBase(file) {
  return file.replace(/[\/.]/g, '_');
}

/**
 * Copies the source/include dirs of `repoDir` into `jobDir`, then applies `overrides`.
 * `incremental`: keep a job directory left by an earlier run and bring it up to date, copying
 * only files whose size or mtime differ and deleting what the source no longer has (outputs of
 * earlier runs in out/ stay; each unit's are cleared before it compiles). Files written from
 * `overrides` last time are recorded, so they are restored from the source when no longer
 * overridden.
 */
export function prepareJobDir({ repoDir, jobDir, project, overrides = {}, incremental = false }) {
  const record = path.join(jobDir, 'out', '.overrides.json');
  if (!incremental || !fs.existsSync(record)) {
    fs.rmSync(jobDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(jobDir, 'out'), { recursive: true });
    for (const d of new Set([...project.sourceDirs, ...project.includeDirs])) {
      const src = path.join(repoDir, d);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(jobDir, d), { recursive: true });
    }
  } else {
    const stale = new Set(JSON.parse(fs.readFileSync(record, 'utf8')));
    for (const d of new Set([...project.sourceDirs, ...project.includeDirs])) syncTree(path.join(repoDir, d), path.join(jobDir, d), stale, d);
    fs.mkdirSync(path.join(jobDir, 'out'), { recursive: true });
  }
  for (const [rel, content] of Object.entries(overrides)) {
    const dst = path.join(jobDir, rel);
    if (content === null) {
      fs.rmSync(dst, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // Unchanged text keeps its mtime, so nothing that depends on it looks modified.
    let same = false;
    try {
      same = fs.readFileSync(dst).equals(Buffer.from(content));
    } catch {}
    if (!same) fs.writeFileSync(dst, content);
  }
  fs.writeFileSync(record, JSON.stringify(Object.keys(overrides)));
}

/** Mirrors `src` into `dst` by size + mtime; `forced`: repo-relative files to copy regardless. */
function syncTree(src, dst, forced, rel) {
  if (!fs.existsSync(src)) {
    fs.rmSync(dst, { recursive: true, force: true });
    return;
  }
  fs.mkdirSync(dst, { recursive: true });
  const have = new Map(fs.readdirSync(dst, { withFileTypes: true }).map((e) => [e.name, e]));
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    const r = `${rel}/${e.name}`;
    const old = have.get(e.name);
    have.delete(e.name);
    if (e.isDirectory()) {
      if (old && !old.isDirectory()) fs.rmSync(d, { force: true });
      syncTree(s, d, forced, r);
      continue;
    }
    if (old?.isDirectory()) fs.rmSync(d, { recursive: true, force: true });
    const a = fs.statSync(s);
    if (old && !forced.has(r)) {
      const b = fs.statSync(d);
      // Whole milliseconds: utimes does not keep every platform's full timestamp precision.
      if (a.size === b.size && Math.floor(a.mtimeMs) === Math.floor(b.mtimeMs)) continue;
    }
    fs.copyFileSync(s, d);
    fs.utimesSync(d, a.atime, a.mtime);
  }
  for (const [name, e] of have) fs.rmSync(path.join(dst, name), { recursive: e.isDirectory(), force: true });
}

/** Fills ${SRC} (repo root as the compiler sees it) and ${TC} (toolchain root) in an argument. */
export function fillPlaceholders(s, roots) {
  return s.replaceAll('${SRC}', roots.src).replaceAll('${TC}', roots.tc ?? '');
}

/** Resolves a named compiler against its configured kit, never against the default runner. */
export function resolveCompileRunner(runners, { toolchain, compiler, preprocessToStdout }, file) {
  const runner = Object.hasOwn(runners ?? {}, toolchain) && runners[toolchain];
  if (!runner) throw new Error(`${file}: no runner configured for toolchain "${toolchain}"`);
  const { type, toolchainRoot: root } = runner;
  if (type !== 'docker' && type !== 'native' && type !== 'wine') throw new Error(`${file}: unknown compiler runner type "${type}" for toolchain "${toolchain}"`);
  if (!compiler) return { ...runner, preprocessToStdout: runner.preprocessToStdout ?? preprocessToStdout };

  const relative = /^\$\{TC\}[\\/]([^:$\x00\r\n]+)$/.exec(compiler)?.[1].split(/[\\/]/);
  if (!relative || relative.some((part) => !part || /[. ]$/.test(part))) {
    throw new Error(`${file}: compiler for toolchain "${toolchain}" must be a path inside \${TC}`);
  }
  const hostRoot = type === 'wine' && typeof root === 'string' ? root.replace(/^Z:(?=[\\/])/i, '').replace(/\\/g, '/') : root;
  const paths = type === 'docker' ? path.win32 : type === 'wine' ? path.posix : path;
  if (typeof hostRoot !== 'string' || !paths.isAbsolute(hostRoot) || (type === 'docker' && !/^[A-Za-z]:[\\/]/.test(hostRoot))) {
    throw new Error(`${file}: runner for toolchain "${toolchain}" needs an absolute toolchainRoot`);
  }
  if (type === 'docker' && !runner.image) throw new Error(`${file}: no Docker image configured for toolchain "${toolchain}"`);
  const clPath = paths.join(hostRoot, ...relative);
  if (type !== 'docker' && !fs.statSync(clPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${file}: compiler for toolchain "${toolchain}" not found at ${clPath}`);
  }
  const toolchainRoot = type === 'wine' ? 'Z:' + hostRoot.replace(/\//g, '\\') : root;
  return { ...runner, clPath, toolchainRoot, preprocessToStdout };
}

/**
 * A unit's linkage prelude (project.unitPrelude): `<dir>/<unit path>.h`, forced into the unit with /FI
 * ahead of its own text. It holds the explicit-template declarations that keep standard-library code
 * out of line, so the game source does not carry them. Null when the unit has none.
 */
export function unitPrelude(project, file, exists) {
  const dir = project.unitPrelude;
  if (!dir) return null;
  const rel = `${dir.replace(/\/+$/, '')}/${file}.h`;
  return exists(rel) ? rel : null;
}

function clArgs({ cflags, includeDirs, src, out, toPath, roots, prelude = null, preprocessToStdout }) {
  const flags = cflags.map((f) => fillPlaceholders(f, roots));
  const inc = includeDirs.map((d) => `/I${toPath(d)}`);
  const fi = prelude ? [`/FI${toPath(prelude)}`] : [];
  // /showIncludes lists every included header (dependency tracking); /Z7 puts debug info in the
  // object, which tells where each function is defined (CoffObject.functionLines). Neither
  // changes codegen.
  // `key`: everything that decides the outputs except where they are written (the cache key).
  const key = [...flags, ...inc, ...fi, '/showIncludes', '/Z7', '/FAcs', toPath(src)];
  const compile = [...flags, ...inc, ...fi, '/showIncludes', '/Z7', '/FAcs', `/Fa${toPath(out + '.cod')}`, `/Fo${toPath(out + '.obj')}`, toPath(src)];
  const preFlags = flags.filter((f) => !/^[/-]c$/.test(f)); // /C is a separate option: preserve comments
  // VC9 lacks /Fi. /E keeps the #line directives needed by lint; the runner writes stdout to .i.
  const preOutput = preprocessToStdout ? ['/E'] : ['/P', `/Fi${toPath(out + '.i')}`];
  const preprocess = [...preFlags, ...inc, ...fi, ...preOutput, toPath(src)];
  return { key, compile, preprocess };
}

// The toolchain packages hold no runtime libraries, and under /FORCE the linker takes a missing
// runtime function for a DLL import: the generated code then calls it through a pointer (FF 15), not
// directly as a statically linked original does. These stand-ins are only there to be called.
const LTCG_RUNTIME = `typedef decltype(sizeof 0) size_type;
extern "C" void td_sink(const void*);
extern "C" int __cdecl __stdio_common_vsscanf(unsigned __int64, const char* b, size_type, const char*, void*, char*) { td_sink(b); return 0; }
void* __cdecl operator new(size_type n) { td_sink(&n); return 0; }
void __cdecl operator delete(void* p, size_type) noexcept { td_sink(p); }
namespace std {
__declspec(noreturn) void __cdecl _Xlength_error(const char* s) { for (;;) td_sink(s); }
__declspec(noreturn) void __cdecl _Xout_of_range(const char* s) { for (;;) td_sink(s); }
}
extern "C" void* __cdecl malloc(size_type n) { td_sink(&n); return 0; }
extern "C" void __cdecl free(void* p) { td_sink(p); }
#pragma function(memcpy)
extern "C" void* __cdecl memcpy(void* d, const void* s, size_type n) { td_sink(d); td_sink(s); td_sink(&n); return d; }
extern "C" void __cdecl __std_exception_copy(const void* a, void* b) { td_sink(a); td_sink(b); }
extern "C" void __cdecl __std_exception_destroy(void* a) { td_sink(a); }
void* __cdecl operator new[](size_type n) { td_sink(&n); return 0; }
void __cdecl operator delete[](void* p) noexcept { td_sink(p); }
void __cdecl operator delete[](void* p, size_type) noexcept { td_sink(p); }
void __stdcall __ehvec_ctor(void* p, size_type, size_type, void (__thiscall*)(void*), void (__thiscall*)(void*)) { td_sink(p); }
void __stdcall __ehvec_dtor(void* p, size_type, size_type, void (__thiscall*)(void*)) { td_sink(p); }
extern "C" void __cdecl _Init_thread_header(int* p) { td_sink(p); }
extern "C" void __cdecl _Init_thread_footer(int* p) { td_sink(p); }
extern "C" int __cdecl atexit(void (__cdecl* f)()) { td_sink((const void*)f); return 0; }
extern "C" int __cdecl _purecall() { td_sink(0); return 0; }
extern "C" __declspec(noreturn) void __cdecl __report_rangecheckfailure() { for (;;) td_sink(0); }
extern "C" __declspec(noreturn) void __cdecl _invalid_parameter_noinfo_noreturn() { for (;;) td_sink(0); }
`;

/**
 * The extra steps of a unit built with link-time code generation (compile.json `ltcg`): its code only
 * exists once the linker generates it, and depends on the objects it is linked with. The unit is
 * compiled again with /GL, its companions as they always are (those in compile.json `gl` with /GL too:
 * the linker then sees into them when it generates the unit), and the linker writes the generated
 * code as an ordinary object (/LTCGOUT) that replaces the unit's own. The plain compile before these
 * steps still supplies the listing. Null for an ordinary unit.
 *   steps  [{ tool: 'cl' | 'link', args }], in order
 *   key    what they add to the unit's cache key
 *   deps   files they read besides the unit's own (its dependencies, like its headers)
 *   runtime  { file, text }: the runtime stand-ins' source, to write before the steps run
 */
export function ltcgPlan({ project, file, cflags, ltcg, out, toPath, roots, exists }) {
  if (!ltcg) return null;
  const own = unitSettings(project, file).toolchain;
  const deps = [];
  const key = ['ltcg'];
  const steps = [file, ...ltcg].map((src, i) => {
    const settings = i ? unitSettings(project, src) : { cflags, toolchain: own };
    if (settings.toolchain !== own) throw new Error(`${file}: ltcg companion ${src} uses another toolchain`);
    const prelude = unitPrelude(project, src, exists);
    if (i) deps.push(src, ...(prelude ? [prelude] : []));
    const args = [...settings.cflags.map((f) => fillPlaceholders(f, roots)), ...project.includeDirs.map((d) => `/I${toPath(d)}`),
      ...(prelude ? [`/FI${toPath(prelude)}`] : []), '/showIncludes', '/Z7', ...(i && !project.compile.gl?.includes(src) ? [] : ['/GL'])];
    key.push(...args, toPath(src));
    return { tool: 'cl', args: [...args, `/Fo${toPath(`${out}.ltcg${i}.obj`)}`, toPath(src)] };
  });
  const runtime = { file: `${out}.ltcgrt.cpp`, text: LTCG_RUNTIME };
  const runtimeFlags = ['/nologo', '/c', '/O1', '/MT', '/GS-'];
  key.push(...runtimeFlags, LTCG_RUNTIME);
  steps.push({ tool: 'cl', args: [...runtimeFlags, `/Fo${toPath(`${out}.ltcg${steps.length}.obj`)}`, toPath(runtime.file)] });
  // Nothing runs the image: unresolved externals are expected (/FORCE). Folding or dropping
  // functions would lose code to compare. A unit with `ltcgRoots` names the functions the rest of
  // the program uses: they keep their calling convention and arguments, and unused copies are dropped.
  const keptNames = project.compile.ltcgRoots?.[file];
  const keep = keptNames ? ['/OPT:REF,NOICF', ...keptNames.map((name) => `/INCLUDE:${name}`)] : ['/OPT:NOREF,NOICF'];
  const link = ['/NOLOGO', '/LTCG', '/DLL', '/NOENTRY', '/NODEFAULTLIB', ...keep, '/INCREMENTAL:NO', '/FORCE'];
  key.push(...link);
  steps.push({ tool: 'link', args: [...link, `/LTCGOUT:${toPath(out + '.iobj')}`, `/OUT:${toPath(out + '.dll')}`, ...steps.map((_, i) => toPath(`${out}.ltcg${i}.obj`))] });
  return { steps, key, deps, runtime };
}

const linkerOf = (clPath) => clPath.replace(/cl\.exe$/i, 'link.exe');

function fillEnv(env, roots) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([k, v]) => [k, fillPlaceholders(v, roots)]));
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Automatic batches get 30 seconds per work wave, with the caller's timeout as
// a floor and a 20-minute scaling cap. Explicit longer maintenance deadlines win.
export function dockerDeadlineMs({ timeoutMs = 120_000, unitCount, jobs = 1, scaleTimeout = false }) {
  return scaleTimeout ? Math.max(timeoutMs, Math.min(1_200_000, Math.ceil(unitCount / Math.max(1, jobs)) * 30_000)) : timeoutMs;
}

/**
 * @param {object} p
 * @param {string} p.jobDir       prepared by prepareJobDir
 * @param {string[]} p.units      repo-relative .cpp files to compile
 * @param {object} p.project      loaded decomp.json
 * @param {Record<string, object>} p.runners  toolchain name -> runner config
 * @returns {Promise<Array<{file, ok, obj, cod, pre, log}>>}
 */
// preprocess(file): whether to also write the /P output (needed only to lint submitted code).
// cache: for docker runners, {dir, capMb} of a compile-output cache (the server's); local runners
// use the contributor's machine-wide cache unless the runner sets `cache: false`.
export async function compileUnits({ jobDir, units, project, runners, timeoutMs = 120_000, scaleTimeout = false, preprocess = () => true, cache = null }) {
  const byToolchain = new Map();
  for (const file of units) {
    const settings = unitSettings(project, file);
    const { toolchain, cflags, env, compiler, ltcg } = settings;
    let group = byToolchain.get(toolchain);
    if (!group) {
      group = { runner: resolveCompileRunner(runners, settings, file), compiler, list: [] };
      byToolchain.set(toolchain, group);
    } else if (group.compiler !== compiler) {
      throw new Error(`${file}: conflicting compiler selections for toolchain "${toolchain}"`);
    }
    group.list.push({ file, cflags, env, ltcg, pre: preprocess(file) });
  }
  const results = [];
  for (const [toolchain, { runner, compiler, list }] of byToolchain) {
    const named = compiler !== undefined;
    if (runner.type === 'docker') results.push(...(await runDocker({ jobDir, list, project, toolchain, runner, named, cache, timeoutMs: dockerDeadlineMs({ timeoutMs, unitCount: list.length, jobs: runner.jobs, scaleTimeout }) })));
    else results.push(...(await runLocal({ jobDir, list, project, toolchain, runner, named, timeoutMs })));
  }
  return results;
}

/**
 * Whether a unit failed because the machine could not write its files (a full disk), not because
 * of its code: the log shows the write error and no diagnostic of the compiler.
 */
export function machineFailed({ compiled = false, log }) {
  return !compiled && /\bI\/O error\b|No space left on device/.test(log ?? '') && !/\berror [A-Z]+\d+\b/.test(log);
}

// Why a unit failed when its own log cannot tell: the container's exit code and output (a full
// disk, a missing image, a killed container) and the outputs a completed compile did not leave.
function containerDiagnostics(r, status, base, wantPre) {
  const lines = [];
  if (r.code !== 0 && !r.timedOut) lines.push(`[compiler container exited with code ${r.code}]`);
  const output = r.output.trim();
  if (output && (r.code !== 0 || status !== 'failed')) lines.push(output);
  if (status === 'complete') {
    const missing = ['.obj', ...(wantPre ? ['.i'] : [])].filter((s) => !fs.existsSync(base + s));
    if (missing.length) lines.push(`[compile completed without writing ${missing.join(', ')}]`);
  } else if (status !== 'failed' && !r.timedOut) {
    lines.push('[unit script did not finish]');
  }
  return lines.length ? '\n' + lines.join('\n') : '';
}

function clearOutputs(jobDir, file) {
  const base = path.join(jobDir, 'out', outputBase(file));
  for (const suffix of ['.obj', '.cod', '.i', '.iobj', '.status', '.log']) fs.rmSync(base + suffix, { force: true });
}

function collect(jobDir, file, log, { completed, timedOut, wantPre, plan = null }) {
  const base = path.join(jobDir, 'out', outputBase(file));
  const exists = (p) => (fs.existsSync(p) ? p : null);
  const ok = completed && !timedOut && !!exists(base + '.obj') && (!wantPre || !!exists(base + '.i'));
  return { file, ok, timedOut, obj: ok ? exists(base + '.obj') : null, cod: ok ? exists(base + '.cod') : null, pre: ok && wantPre ? exists(base + '.i') : null, log, includes: [...new Set([...projectIncludes(log, jobDir), ...(plan?.deps ?? [])])], ...(plan && { ltcg: true }) };
}

/**
 * Repo-relative headers a unit includes, from cl /showIncludes ("Note: including file: <path>").
 * Paths outside the job directory (compiler and SDK headers) are left out.
 */
export function projectIncludes(log, jobDir) {
  // cl prints the path as given on the command line joined with its own backslashes, so one path
  // may mix separators (Z:\job/src\WoW/x.h); compare with forward slashes only.
  const slash = (s) => s.replace(/\\/g, '/').toLowerCase();
  const roots = ['z:/job/', slash(path.resolve(jobDir)) + '/', 'z:' + slash(path.resolve(jobDir)) + '/'];
  const out = new Set();
  const names = new Map();
  for (const m of (log ?? '').matchAll(/Note: including file:\s*(.+?)\s*$/gm)) {
    const p = m[1].trim().replace(/\\/g, '/');
    const lower = p.toLowerCase();
    const root = roots.find((r) => lower.startsWith(r));
    if (!root) continue;
    const rel = path.posix.normalize(p.slice(root.length));
    if (!rel.startsWith('../')) out.add(onDiskPath(jobDir, rel, names));
  }
  return [...out];
}

/**
 * `rel` spelled as the files under `dir` are: cl 19.16 prints the including file's folder in lower
 * case, which on Linux names no file. Unchanged when there is no such file. `names`: the folders
 * read so far (folder -> lower-case name -> name).
 */
function onDiskPath(dir, rel, names) {
  let at = '';
  for (const part of rel.split('/')) {
    let entries = names.get(at);
    if (!entries) {
      entries = new Map();
      try {
        for (const n of fs.readdirSync(path.join(dir, at))) entries.set(n, n).set(n.toLowerCase(), n);
      } catch {}
      names.set(at, entries);
    }
    const name = entries.get(part) ?? entries.get(part.toLowerCase());
    if (name === undefined) return rel;
    at = at ? `${at}/${name}` : name;
  }
  return at;
}

/** The local ID of a Docker image (what `docker run` would start), or null when unknown. */
async function imageId(docker, image) {
  const r = await run(docker, ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 60_000 });
  const id = r.code === 0 ? r.output.trim() : '';
  return /^sha256:[0-9a-f]{64}$/.test(id) ? id : null;
}

// Docker runner (the server). With `cache` (compileUnits), units whose inputs match an earlier
// compile take its outputs and only the rest go into the container; when every unit hits, no
// container starts. The container runs the image by ID, the same ID the cache key holds. Each
// unit's preprocessing pass runs alongside its compile; its output is kept only on success.
async function runDocker({ jobDir, list, project, toolchain, runner, named, timeoutMs, cache: cacheOptions = null }) {
  const toPath = (rel) => 'Z:\\job' + (rel ? '\\' + rel.replace(/\//g, '\\') : '');
  const roots = { src: 'Z:\\job', tc: runner.toolchainRoot ?? 'Z:\\opt\\toolchain' };
  const jobs = runner.jobs ?? 1;
  const docker = runner.docker ?? 'docker';
  const { preprocessToStdout } = runner;
  const compiler = named ? `${shQuote(runner.wine ?? 'wine')} ${shQuote(runner.clPath)}` : 'td_cl';
  const results = new Array(list.length);
  const id = cacheOptions ? await imageId(docker, runner.image) : null;
  const cache = id ? new CompileCache({ jobDir, dir: cacheOptions.dir, capMb: cacheOptions.capMb }) : null;
  const context = cache ? { image: id, tree: treeListHash(jobDir, [...project.sourceDirs, ...project.includeDirs]),
    ...(named && { toolchain, compiler, tc: roots.tc, preprocessToStdout }) } : null;
  const todo = [];
  // One script per unit, run `jobs` at a time inside the container.
  list.forEach(({ file, cflags, env, ltcg, pre }, i) => {
    const out = `out/${outputBase(file)}`;
    const exists = (rel) => fs.existsSync(path.join(jobDir, rel));
    const prelude = unitPrelude(project, file, exists);
    const plan = ltcgPlan({ project, file, cflags, ltcg, out, toPath, roots, exists });
    const { key: keyArgs, compile, preprocess } = clArgs({ cflags, includeDirs: project.includeDirs, src: file, out, toPath, roots, prelude, preprocessToStdout });
    const filled = fillEnv(named ? { ...runner.env, ...env } : env, roots);
    clearOutputs(jobDir, file);
    const key = cache ? cache.manifestKey({ runner, args: [...keyArgs, ...(plan?.key ?? [])], root: roots.src, env: filled, file, prelude, context }) : null;
    const hit = key && cache.restore(key, path.join(jobDir, out), { wantPre: pre, root: roots.src });
    if (hit) {
      results[i] = { ...collect(jobDir, file, hit.log, { completed: true, timedOut: false, wantPre: pre, plan }), cached: true };
      return;
    }
    if (plan) fs.writeFileSync(path.join(jobDir, plan.runtime.file), plan.runtime.text);
    todo.push({ i, file, pre, key, plan });
    const log = shQuote(`/job/${out}.log`);
    const preLog = shQuote(`/job/${out}.pre.log`);
    const exports = Object.entries(filled).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`${file}: invalid Docker environment variable ${JSON.stringify(k)}`);
      return `export ${k}=${shQuote(v)}`;
    });
    const status = shQuote(`/job/${out}.status`);
    const cl = (args) => `${compiler} ${args.map(shQuote).join(' ')}`;
    // td_cl runs whatever TD_CL names, so the image's own wrapper also runs the linker beside cl.exe.
    const linker = named ? `${shQuote(runner.wine ?? 'wine')} ${shQuote(linkerOf(runner.clPath))}` : 'TD_CL="${TD_CL%cl.exe}link.exe"; td_cl';
    const ltcgLines = plan ? [...plan.steps.map(({ tool, args }) => `( ${tool === 'link' ? linker : compiler} ${args.map(shQuote).join(' ')} ) >> ${log} 2>&1 || { echo failed > ${status}; exit 1; }`),
      `mv -f ${shQuote(`/job/${out}.iobj`)} ${shQuote(`/job/${out}.obj`)} 2>> ${log} || { echo failed > ${status}; exit 1; }`] : [];
    const preRedirect = preprocessToStdout ? `> ${shQuote(`/job/${out}.i`)} 2> ${preLog}` : `> ${preLog} 2>&1`;
    const unit = ['. /opt/td/env.sh', ...exports, `printf '%s\\n' ${shQuote(`== ${file}`)} > ${log}`,
      ...(pre
        ? [`${cl(preprocess)} ${preRedirect} &`, 'p=$!', `${cl(compile)} >> ${log} 2>&1; c=$?`, 'wait $p; q=$?',
          `[ $c -eq 0 ] || { echo failed > ${status}; exit 1; }`, `cat ${preLog} >> ${log}`, `[ $q -eq 0 ] || { echo failed > ${status}; exit 1; }`]
        : [`${cl(compile)} >> ${log} 2>&1 || { echo failed > ${status}; exit 1; }`]),
      ...ltcgLines,
      `echo complete > ${status}`];
    fs.writeFileSync(path.join(jobDir, out + '.sh'), unit.join('\n') + '\n');
  });
  if (todo.length) {
    const startedMs = Date.now();
    const scripts = todo.map(({ file }) => shQuote(`/job/out/${outputBase(file)}.sh`));
    const lines = ['#!/bin/sh', 'set -u', '. /opt/td/env.sh', `printf '%s\\0' ${scripts.join(' ')} | xargs -0 -P ${jobs} -n 1 sh`];
    fs.writeFileSync(path.join(jobDir, 'build.sh'), lines.join('\n') + '\n');
    // With userns-remap the container user maps to an unprivileged host UID, so it
    // needs write access to the job dir. The jobs parent dir stays private (0700).
    fs.chmodSync(jobDir, 0o777);
    fs.chmodSync(path.join(jobDir, 'out'), 0o777);

    // Containerized workers share jobs through a named volume, not daemon-host paths.
    const jobSubpath = runner.jobVolume ? path.relative(runner.jobVolumeRoot, jobDir) : null;
    if (jobSubpath !== null && (!jobSubpath || jobSubpath.startsWith('..') || path.isAbsolute(jobSubpath))) {
      throw new Error('compiler job must be inside jobVolumeRoot');
    }
    const name = `td-${crypto.randomBytes(6).toString('hex')}`;
    const args = [
      'run', '--rm', '--name', name,
      '--network', 'none',
      '--read-only',
      '--tmpfs', '/tmp:rw,exec,size=512m',
      '--memory', runner.memory ?? '1g',
      '--memory-swap', runner.memory ?? '1g',
      '--cpus', String(runner.cpus ?? 1),
      '--pids-limit', String(runner.pids ?? 256),
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--user', runner.user ?? '1000:1000',
      ...(runner.runtime ? ['--runtime', runner.runtime] : []),
      ...(runner.jobVolume
        ? ['--mount', `type=volume,source=${runner.jobVolume},target=/job,volume-subpath=${jobSubpath}`]
        : ['-v', `${path.resolve(jobDir)}:/job:rw`]),
      id ?? runner.image,
      'sh', '/job/build.sh',
    ];
    const r = await run(docker, args, { timeoutMs, onTimeout: async () => {
      const killed = await run(docker, ['kill', name]);
      if (killed.code !== 0) throw new Error(`could not cancel compiler container ${name}: ${killed.output}`);
    } });
    for (const { i, file, pre, key, plan } of todo) {
      const base = path.join(jobDir, 'out', outputBase(file));
      const status = fs.existsSync(base + '.status') ? fs.readFileSync(base + '.status', 'utf8').trim() : '';
      const timedOut = r.timedOut && status !== 'complete' && status !== 'failed';
      const log = (fs.existsSync(base + '.log') ? fs.readFileSync(base + '.log', 'utf8') : '') + (timedOut ? '\n[build timed out]' : '');
      results[i] = collect(jobDir, file, log, { completed: status === 'complete', timedOut, wantPre: pre, plan });
      if (key && results[i].ok) cache.store(key, base, { includes: results[i].includes, log, hasPre: pre, root: roots.src, startedMs });
      if (!results[i].ok) results[i].log += containerDiagnostics(r, status, base, pre);
    }
  }
  cache?.prune();
  return results;
}

// Local runners (contributors): each compiler process takes a machine-wide slot (slots.js), so
// several agents compiling at once share the cores instead of oversubscribing them, and each
// unit's outputs go through the machine-wide compile cache (compile-cache.js). The preprocessing
// pass runs alongside the compile; it is discarded when the compile fails.
async function runLocal({ jobDir, list, project, toolchain, runner, named, timeoutMs }) {
  const absJob = path.resolve(jobDir);
  const toPath =
    runner.type === 'wine'
      ? (rel) => 'Z:' + path.posix.join(absJob, rel).replace(/\//g, '\\')
      : (rel) => path.join(absJob, rel);
  const roots = { src: toPath('').replace(/[\\/]$/, ''), tc: runner.toolchainRoot };
  const cache = new CompileCache({ jobDir: absJob, dir: runner.cache === false ? null : undefined });
  const runnerEnv = named ? fillEnv(runner.env, roots) : runner.env;
  const context = cache.enabled ? { compiler: compilerId(runner), tree: treeListHash(absJob, [...project.sourceDirs, ...project.includeDirs]),
    ...(named && { toolchain, tc: roots.tc, preprocessToStdout: runner.preprocessToStdout, runnerEnv }) } : null;
  const slot = runner.slots === false ? async () => () => {} : () => acquireSlot();
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      const { file, cflags, env: unitEnv, ltcg, pre: wantPre } = list[i];
      const filled = fillEnv(unitEnv, roots);
      const env = { ...process.env, ...runnerEnv, ...filled };
      const out = `out/${outputBase(file)}`;
      const base = path.join(absJob, out);
      const exists = (rel) => fs.existsSync(path.join(absJob, rel));
      const prelude = unitPrelude(project, file, exists);
      const plan = ltcgPlan({ project, file, cflags, ltcg, out, toPath, roots, exists });
      const { key: keyArgs, compile, preprocess } = clArgs({ cflags, includeDirs: project.includeDirs, src: file, out, toPath, roots, prelude, preprocessToStdout: runner.preprocessToStdout });
      const [cmd, pre] = runner.type === 'wine' ? [runner.wine ?? 'wine', [runner.clPath]] : [runner.clPath, []];
      clearOutputs(jobDir, file);
      const key = cache.enabled ? cache.manifestKey({ runner, args: [...keyArgs, ...(plan?.key ?? [])], root: roots.src, env: filled, file, prelude, context }) : null;
      const hit = key && cache.restore(key, base, { wantPre, root: roots.src });
      if (hit) {
        results[i] = { ...collect(jobDir, file, hit.log, { completed: true, timedOut: false, wantPre, plan }), cached: true };
        continue;
      }
      if (plan) fs.writeFileSync(path.join(absJob, plan.runtime.file), plan.runtime.text);
      const startedMs = Date.now();
      const step = async (args, stdoutFile) => {
        const release = await slot();
        try {
          return await run(cmd, [...pre, ...args], { timeoutMs, env, cwd: absJob, stdoutFile });
        } finally {
          release();
        }
      };
      const [a, b] = await Promise.all([step(compile), wantPre ? step(preprocess, runner.preprocessToStdout ? base + '.i' : undefined) : { code: 0, output: '', timedOut: false }]);
      let completed = a.code === 0 && b.code === 0;
      let timedOut = a.timedOut || (a.code === 0 && b.timedOut);
      let output = `${a.output}${a.code === 0 ? b.output : ''}`;
      for (const { tool, args } of completed && plan ? plan.steps : []) {
        const release = await slot();
        let r;
        try {
          r = await (tool === 'link'
            ? run(runner.type === 'wine' ? cmd : linkerOf(cmd), [...pre.map(linkerOf), ...args], { timeoutMs, env, cwd: absJob })
            : run(cmd, [...pre, ...args], { timeoutMs, env, cwd: absJob }));
        } finally {
          release();
        }
        output += r.output;
        timedOut = r.timedOut;
        completed = r.code === 0 && !timedOut && (tool !== 'link' || fs.existsSync(base + '.iobj'));
        if (!completed) break;
        if (tool === 'link') fs.renameSync(base + '.iobj', base + '.obj');
      }
      const log = `== ${file}\n${output}${timedOut ? '\n[build timed out]' : ''}`;
      results[i] = collect(jobDir, file, log, { completed, timedOut, wantPre, plan });
      if (key && results[i].ok) cache.store(key, base, { includes: results[i].includes, log, hasPre: wantPre, root: roots.src, startedMs });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, runner.jobs ?? 1) }, worker));
  cache.prune();
  return results;
}

export function run(cmd, args, { timeoutMs = 120_000, env, cwd, onTimeout, stdoutFile } = {}) {
  return new Promise((resolve, reject) => {
    const fd = stdoutFile === undefined ? null : fs.openSync(stdoutFile, 'w');
    let child;
    try {
      child = spawn(cmd, args, { env, cwd, windowsHide: true, ...(fd === null ? {} : { stdio: ['ignore', fd, 'pipe'] }) });
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
    let output = '';
    let timedOut = false;
    let cancellation = Promise.resolve();
    const cap = (d) => {
      if (output.length < 200_000) output += d.toString();
    };
    child.stdout?.on('data', cap);
    child.stderr.on('data', cap);
    const t = setTimeout(() => {
      timedOut = true;
      cancellation = Promise.resolve().then(() => onTimeout?.());
      // Attach a handler immediately; close still awaits and propagates failure.
      cancellation.catch(() => child.kill('SIGKILL'));
      if (!onTimeout) child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(t);
      resolve({ code: -1, output: output + `\n${e.message}`, timedOut });
    });
    child.on('close', async (code) => {
      clearTimeout(t);
      try {
        await cancellation;
        resolve({ code, output, timedOut });
      } catch (e) {
        reject(e);
      }
    });
  });
}
