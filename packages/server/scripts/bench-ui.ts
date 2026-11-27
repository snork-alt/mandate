/**
 * Benchmark of the calls the web UI makes, in-process, against a copy of real data.
 *
 *   BENCH_HOME=<copy of ~/.mandate> BENCH_PROJECT=<id> npx tsx scripts/bench-ui.ts [--set=core|all] [--only=a,b]
 *       [--phases=cold,warm,commit,conc] [--json=<file>] [--profile=<file.cpuprofile>]
 *
 * Opens the project like the server does (projectOpener) and calls each MCP tool as the web UI session:
 *   cold    the first call of a fresh process (one child process per call: nothing in memory);
 *   first   the first call of this process (other calls ran before it: shared caches may be warm);
 *   warm    a repeated call with nothing changed (best of 2);
 *   commit  the first call after an agent commit that edits a spec (a fresh commit before every call);
 *   conc    10 identical doc_list calls + project_overview + flow_next at once, right after a commit, then warm:
 *           the slowest call's latency.
 * --profile writes a CPU profile of the commit and conc phases only (the server's own background work after a commit
 * included: index sync, integrity check).
 * Per call: wall ms, the process's own CPU ms, and the number of child processes (git) it spawned; the last two do
 * not depend on how busy the machine is.
 *
 * The data dir paths of projects.json are remapped to <BENCH_HOME>/projects/<id>/repo; remotes, auto-push and
 * embeddings are off, so nothing outside BENCH_HOME is read or written. The commits stay in the bench copy.
 */
import { spawn as spawnChild } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Count child processes (git): patched before the server modules load.
let spawns = 0;
{
  const cp = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
  const real = cp.spawn;
  cp.spawn = ((...a: Parameters<typeof real>) => {
    spawns++;
    // BENCH_SPAWNS=1: which git commands run (the arguments after the `-c` settings).
    if (process.env.BENCH_SPAWNS) console.error(`    spawn ${(a[1] as string[]).filter((x, i, l) => x !== '-c' && l[i - 1] !== '-c').join(' ').slice(0, 110)}`);
    return real(...a);
  }) as typeof real;
  syncBuiltinESMExports();
}

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const home = path.resolve(process.env.BENCH_HOME ?? path.join(import.meta.dirname, '../../../data/bench-home'));
const projectId = process.env.BENCH_PROJECT ?? 'wafrchain3-specs';
process.env.MANDATE_HOME = home;
const repoDir = path.join(home, 'projects', projectId, 'repo');

const { loadConfig } = await import('../src/config.js');
const { projectOpener } = await import('../src/projects/registry.js');
const { callTool } = await import('../src/mcp/define.js');
const { TOOLS } = await import('../src/mcp/server.js');
type ToolContext = import('../src/mcp/define.js').ToolContext;

/* ------------------------------------------------------------------ targets (from the files: nothing is warmed) */

const count = (s: string, needle: string) => s.split(needle).length - 1;
const specFiles = readdirSync(path.join(repoDir, 'specs')).filter((f) => f.endsWith('.md'));
// The spec with the most implemented sections (the heaviest spec page).
const spec = specFiles.map((f) => ({ id: f.slice(0, -3), n: count(readFileSync(path.join(repoDir, 'specs', f), 'utf8'), 'implementedCommit') })).sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))[0]!.id;
const wo = readdirSync(path.join(repoDir, 'work-orders')).filter((f) => f.endsWith('.md')).sort().at(-1)!.slice(0, -3);
const requests = readFileSync(path.join(repoDir, 'feedback.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { id: string; status: string });
const req = (requests.filter((r) => r.status === 'open').at(-1) ?? requests.at(-1))!.id;
const std = readdirSync(path.join(repoDir, 'standards')).filter((f) => f.endsWith('.md')).sort()[0]?.slice(0, -3);
const specRef = `mandate://specs/${spec}`;
const since = new Date(Date.now() - 7 * 86400_000).toISOString();

type Call = [label: string, tool: string, args: Record<string, unknown>];
/** The calls named in the performance goal. */
const CORE: Call[] = [
  ['doc_list specs', 'doc_list', { kind: 'specs' }],
  ['doc_list standards', 'doc_list', { kind: 'standards' }],
  ['doc_list components', 'doc_list', { kind: 'components' }],
  ['doc_list work-orders', 'doc_list', { kind: 'work-orders' }],
  ['doc_list feedback', 'doc_list', { kind: 'feedback' }],
  ['project_overview', 'project_overview', {}],
  ['flow_next', 'flow_next', {}],
  ['architecture_get', 'architecture_get', {}],
  ['git_status', 'git_status', {}],
  ['doc_get spec', 'doc_get', { kind: 'specs', id: spec }],
  ['history_get spec', 'history_get', { ref: specRef, limit: 500 }],
  ['spec_implementation', 'spec_implementation', { id: spec }],
  ['doc_feedback spec', 'doc_feedback', { kind: 'specs', id: spec }],
];
/** The other calls of the main pages. */
const MORE: Call[] = [
  ['list questions open', 'list', { of: 'questions', status: 'open' }],
  ['list decisions', 'list', { of: 'decisions' }],
  ['activity_list', 'activity_list', { since, includeHeartbeats: false }],
  ['agents_presence', 'agents_presence', {}],
  ['flow_next request', 'flow_next', { request: req }],
  ['get work-order', 'get', { of: 'work-orders', ref: wo }],
  ['doc_get work-order', 'doc_get', { kind: 'work-orders', id: wo }],
  ['get request', 'get', { of: 'requests', ref: req }],
  ['graph_node spec', 'graph_node', { uri: specRef }],
  ['contributors spec', 'contributors', { refs: [specRef] }],
  ['graph_neighbors spec', 'graph_neighbors', { uri: specRef, depth: 1, limit: 12 }],
  ['list questions ctx', 'list', { of: 'questions', status: 'open', limit: 50, context: specRef }],
  ['comments spec', 'list', { of: 'comments', target: specRef, includeResolved: true }],
  ['audit_list spec', 'audit_list', { target: specRef, status: ['requested', 'in_progress'] }],
  ['lineage spec', 'lineage', { ref: specRef }],
  ...(std ? ([['standard_usage', 'standard_usage', { id: std }]] as Call[]) : []),
  ['decision_access', 'decision_access', {}],
];
const only = arg('only')?.split(',');
const CALLS = [...CORE, ...(arg('set') === 'all' ? MORE : [])].filter(([label]) => !only || only.includes(label));
const phases = new Set((arg('phases') ?? 'cold,warm,commit,conc').split(','));

/* ------------------------------------------------------------------ the project, as the server opens it */

async function open() {
  const config = loadConfig();
  const found = config.projects.find((p) => p.id === projectId);
  if (!found) throw new Error(`project ${projectId} not in ${home}`);
  const { github: _g, remote: _r, ...rest } = found as typeof found & { remote?: unknown };
  const p = { ...rest, dataDir: repoDir, autoPush: { ...found.autoPush, enabled: false } };
  if (!p.index.path.startsWith(home)) throw new Error('index path outside the bench home');
  const t = performance.now();
  const rt = await projectOpener(config, { log: { info() {}, warn() {}, error: (m: string) => console.error(m) } as never, provider: null, integrityIntervalMs: 0, activityPollMs: 0 })(p as never);
  const ui = { ...rt.ctx, principal: { kind: 'ui', user: { login: 'bench', avatarUrl: '' } }, access: 'read', uiAccess: 'read' } as unknown as ToolContext;
  const agent = { ...rt.ctx, principal: { kind: 'user', login: 'bench', project: projectId, via: 'pat', tokenId: 't', tokenName: 'bench' }, access: 'write', clientName: 'bench-agent' } as unknown as ToolContext;
  return { rt, ui, agent, openMs: Math.round(performance.now() - t) };
}

interface Sample {
  ms: number;
  cpu: number;
  spawns: number;
  error?: string;
}

async function timed(ctx: ToolContext, tool: string, args: Record<string, unknown>): Promise<Sample> {
  const def = TOOLS.find((t) => t.name === tool);
  if (!def) return { ms: 0, cpu: 0, spawns: 0, error: `no tool ${tool}` };
  const s0 = spawns;
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  const r = await callTool(def, args, ctx);
  const c = process.cpuUsage(c0);
  return {
    ms: Math.round(performance.now() - t0),
    cpu: Math.round((c.user + c.system) / 1000),
    spawns: spawns - s0,
    ...(r.isError ? { error: JSON.stringify(r.structuredContent).slice(0, 200) } : {}),
  };
}

/* ------------------------------------------------------------------ child: one cold call */

const coldLabel = arg('cold');
if (coldLabel) {
  const c = CALLS.find(([l]) => l === coldLabel) ?? [...CORE, ...MORE].find(([l]) => l === coldLabel)!;
  const { rt, ui, openMs } = await open();
  const s = await timed(ui, c[1], c[2]);
  console.log(`BENCH ${JSON.stringify({ ...s, openMs })}`);
  await rt.close();
  process.exit(0);
}

/* ------------------------------------------------------------------ parent */

function coldRun(label: string): Promise<Sample & { openMs?: number }> {
  return new Promise((resolve) => {
    const child = spawnChild(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), `--cold=${label}`, '--set=all'], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.on('close', () => {
      const m = /^BENCH (.*)$/m.exec(out);
      resolve(m ? JSON.parse(m[1]!) : { ms: 0, cpu: 0, spawns: 0, error: 'child failed' });
    });
  });
}

const rows = new Map<string, Record<string, Sample>>(CALLS.map(([l]) => [l, {}]));
const note = (label: string, phase: string, s: Sample) => {
  rows.get(label)![phase] = s;
  console.error(`  ${phase.padEnd(7)} ${label.padEnd(24)} ${String(s.ms).padStart(7)} ms  cpu ${String(s.cpu).padStart(6)}  spawns ${String(s.spawns).padStart(4)}${s.error ? `  ERR ${s.error}` : ''}`);
};

if (phases.has('cold')) for (const [label] of CALLS) note(label, 'cold', await coldRun(label));

const { rt, ui, agent, openMs } = await open();
console.error(`open: ${openMs} ms; spec ${spec}, work order ${wo}, request ${req}`);

let n = 0;
/** One agent commit that edits a spec (every derived view of the project depends on it). */
async function commit(): Promise<void> {
  const def = TOOLS.find((t) => t.name === 'spec_update_meta')!;
  const r = await callTool(def, { ref: specRef, tldr: `Bench edit ${++n} ${Date.now()}. Short summary used only by the benchmark.` }, agent);
  if (r.isError) throw new Error(`commit failed: ${JSON.stringify(r.structuredContent).slice(0, 300)}`);
}

if (phases.has('warm') || phases.has('commit')) {
  for (const [label, tool, args] of CALLS) note(label, 'first', await timed(ui, tool, args));
}
if (phases.has('warm')) {
  for (const [label, tool, args] of CALLS) {
    const a = await timed(ui, tool, args);
    const b = await timed(ui, tool, args);
    note(label, 'warm', a.ms <= b.ms ? a : b);
  }
}
const profileFile = arg('profile');
let profiler: import('node:inspector').Session | undefined;
if (profileFile) {
  const { Session } = await import('node:inspector');
  profiler = new Session();
  profiler.connect();
  await new Promise<void>((r) => profiler!.post('Profiler.enable', () => profiler!.post('Profiler.start', () => r())));
}
if (phases.has('commit')) {
  for (const [label, tool, args] of CALLS) {
    await commit();
    note(label, 'commit', await timed(ui, tool, args));
  }
}

const conc: Record<string, { max: number; total: number; each: Record<string, number> }> = {};
if (phases.has('conc')) {
  const batch = async (name: string) => {
    const t0 = performance.now();
    const each: Record<string, number> = {};
    const one = async (label: string, tool: string, args: Record<string, unknown>) => {
      const s = await timed(ui, tool, args);
      each[label] = Math.max(each[label] ?? 0, s.ms);
      if (s.error) console.error(`  conc ${label}: ERR ${s.error}`);
    };
    await Promise.all([...Array.from({ length: 10 }, () => one('doc_list specs x10', 'doc_list', { kind: 'specs' })), one('project_overview', 'project_overview', {}), one('flow_next', 'flow_next', {})]);
    conc[name] = { max: Math.max(...Object.values(each)), total: Math.round(performance.now() - t0), each };
    console.error(`  conc ${name}: max ${conc[name]!.max} ms ${JSON.stringify(each)}`);
  };
  await commit();
  await batch('after-commit');
  await batch('warm');
}

if (profiler) await new Promise<void>((r) => profiler!.post('Profiler.stop', (_e, p) => (writeFileSync(profileFile!, JSON.stringify(p.profile)), r())));

const pad = (s: unknown, w: number) => String(s ?? '-').padStart(w);
const cell = (s?: Sample) => (s ? (s.error ? 'ERR' : `${s.ms}`) : '-');
console.log(`${'call (wall ms)'.padEnd(26)}${pad('cold', 8)}${pad('first', 8)}${pad('warm', 8)}${pad('commit', 8)}   ${'cpu ms / git spawns after a commit'}`);
for (const [label, r] of rows) console.log(`${label.padEnd(26)}${pad(cell(r.cold), 8)}${pad(cell(r.first), 8)}${pad(cell(r.warm), 8)}${pad(cell(r.commit), 8)}   ${r.commit ? `${r.commit.cpu} / ${r.commit.spawns}` : ''}`);
for (const [name, c] of Object.entries(conc)) console.log(`concurrent ${name}: slowest ${c.max} ms (batch ${c.total} ms) ${JSON.stringify(c.each)}`);
const json = arg('json');
if (json) writeFileSync(json, JSON.stringify({ at: new Date().toISOString(), spec, wo, req, rows: Object.fromEntries(rows), conc }, null, 1));
await rt.close();
process.exit(0);
