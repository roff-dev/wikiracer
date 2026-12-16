// Step 1 of the map pipeline: fetch the five SQL dumps for the newest
// complete monthly run from the mirror and check each against the official md5sums file.
//
//   node pipeline/download.mjs [--run YYYYMMDD] [--out <dir>] [--check]
//
// Default out is pipeline/work/dumps-<run>/. Files already there are hashed, not re-fetched;
// a verified file is recorded in run.json (with size and mtime) so later runs skip the hash.
// Exit 2 means no complete run was found: the current map stays live. --check only prints the
// run it would fetch (`run=YYYYMMDD`, for the refresh workflow) and downloads nothing.
// Exit 3 means neither dumps.wikimedia.org nor the mirror answered, after retries: also nothing
// to do but try again later.
//
// Every request is retried on timeouts, network errors and 5xx answers; the run list, status
// and md5sums come from dumps.wikimedia.org, or from the mirror when it doesn't answer.
// DUMPS_OFFICIAL and DUMPS_MIRROR replace the two base URLs, and DUMPS_RETRY_WAITS (comma-
// separated ms) the waits between tries, and DUMPS_STALL_MS how long a download may go without
// data before it resumes, for testing these paths.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { describe, fetchRetry, textFetcher, Unreachable } from './lib/fetch.mjs';

const OFFICIAL = process.env.DUMPS_OFFICIAL ?? 'https://dumps.wikimedia.org/enwiki';
const MIRROR = process.env.DUMPS_MIRROR ?? 'https://mirror.accum.se/mirror/wikimedia.org/dumps/enwiki';
const RETRY = process.env.DUMPS_RETRY_WAITS ? { waits: process.env.DUMPS_RETRY_WAITS.split(',').map(Number) } : {};
// resumed tries per host for one dump file, and how long a download may go without data
const RESUMES = 3;
const STALL_MS = +(process.env.DUMPS_STALL_MS ?? 120_000);
// dumpstatus.json job → file suffix
const TABLES = {
  pagetable: 'page',
  pagelinkstable: 'pagelinks',
  linktargettable: 'linktarget',
  redirecttable: 'redirect',
  pagepropstable: 'page_props',
};

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };

const getText = textFetcher([{ name: 'dumps.wikimedia.org', base: OFFICIAL }, { name: 'mirror', base: MIRROR }], RETRY);

// Monthly runs are dated the 1st; the 20th runs are skipped.
async function findRun() {
  const listing = await getText('');
  const runs = [...listing.matchAll(/href="(\d{6}01)\/"/g)].map((m) => m[1]).sort().reverse();
  for (const run of runs.slice(0, 3)) {
    if (await runFiles(run)) return run;
    console.log(`${run}: tables not finished, trying the previous run`);
  }
  return null;
}

// The five files with their sizes, or null if any table job isn't done.
async function runFiles(run) {
  const status = JSON.parse(await getText(`${run}/dumpstatus.json`));
  const files = [];
  for (const [job, table] of Object.entries(TABLES)) {
    const j = status.jobs[job];
    const name = `enwiki-${run}-${table}.sql.gz`;
    if (j?.status !== 'done' || !j.files?.[name]) return null;
    files.push({ name, size: j.files[name].size });
  }
  return files;
}

async function md5sums(run) {
  const text = await getText(`${run}/enwiki-${run}-md5sums.txt`);
  return new Map(text.trim().split('\n').map((l) => { const [md5, name] = l.trim().split(/\s+/); return [name, md5]; }));
}

async function md5File(path) {
  const hash = createHash('md5');
  await pipeline(createReadStream(path, { highWaterMark: 1 << 22 }), hash);
  return hash.digest('hex');
}

// Fetch to <name>.part, resuming with a Range request if a partial file is there. Each host gets
// a few resumed tries before the next one takes over from the same byte.
async function fetchFile(run, file, path) {
  const part = `${path}.part`;
  const have = () => (existsSync(part) ? statSync(part).size : 0);
  for (const base of [MIRROR, OFFICIAL]) {
    const where = base === MIRROR ? 'mirror' : 'dumps.wikimedia.org';
    for (let tries = 0; tries < RESUMES && have() < file.size; tries++) {
      const from = have();
      let res;
      try {
        res = await fetchRetry(`${base}/${run}/${file.name}`, from ? { headers: { Range: `bytes=${from}-` } } : {}, RETRY);
      } catch (e) {
        console.log(`  ${where} unreachable (${describe(e)})`);
        break;
      }
      if (!(res.ok && (from ? res.status === 206 : res.status === 200))) {
        console.log(`  ${res.status} from ${where}`);
        await res.body?.cancel();
        break;
      }
      const t0 = Date.now();
      let got = 0, lastLog = 0, stall;
      const body = Readable.fromWeb(res.body);
      // a connection that stays open but sends nothing would otherwise hang the step
      const arm = () => { clearTimeout(stall); stall = setTimeout(() => body.destroy(new Error(`no data for ${STALL_MS / 1000} s`)), STALL_MS); };
      arm();
      body.on('data', (c) => {
        arm();
        got += c.length;
        if (Date.now() - lastLog > 15000) {
          lastLog = Date.now();
          const mbps = got / 1e6 / ((Date.now() - t0) / 1000);
          console.log(`  ${(((from + got) / file.size) * 100).toFixed(1)}% at ${mbps.toFixed(1)} MB/s`);
        }
      });
      try {
        await pipeline(body, createWriteStream(part, { flags: from ? 'a' : 'w' }));
      } catch (e) {
        console.log(`  interrupted at ${((have() / file.size) * 100).toFixed(1)}% (${describe(e)}); resuming`);
      } finally {
        clearTimeout(stall);
      }
    }
    if (have() === file.size) break;
  }
  if (!existsSync(part) || statSync(part).size !== file.size) throw new Error(`${file.name}: download incomplete`);
  renameSync(part, path);
}

let run, files;
try {
  run = opt('--run') ?? (await findRun());
  files = run && (await runFiles(run));
} catch (e) {
  if (!(e instanceof Unreachable)) throw e;
  console.log(`Wikimedia dumps unreachable (${e.message}). The current map stays live.`);
  process.exit(3);
}
if (!run) {
  console.log('No complete monthly run found. The current map stays live.');
  process.exit(2);
}
if (!files) {
  console.log(`${run}: tables not finished. The current map stays live.`);
  process.exit(2);
}
if (args.includes('--check')) {
  console.log(`run=${run}`);
  process.exit(0);
}
const sums = await md5sums(run);
const out = opt('--out') ?? join(dirname(fileURLToPath(import.meta.url)), 'work', `dumps-${run}`);
mkdirSync(out, { recursive: true });
const recordPath = join(out, 'run.json');
const prev = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : { files: [] };
const record = { run, files: [] };

console.log(`Run ${run} → ${out}`);
for (const file of files) {
  const path = join(out, file.name);
  const md5 = sums.get(file.name);
  if (!md5) throw new Error(`${file.name}: not in md5sums`);
  const seen = prev.files.find((f) => f.name === file.name);
  const st = existsSync(path) ? statSync(path) : null;
  if (st && seen && seen.md5 === md5 && seen.size === st.size && seen.mtimeMs === st.mtimeMs) {
    console.log(`${file.name}: verified earlier`);
    record.files.push(seen);
    continue;
  }
  if (!st || st.size !== file.size) {
    console.log(`${file.name}: fetching ${(file.size / 1e9).toFixed(2)} GB`);
    await fetchFile(run, file, path);
  }
  const t0 = Date.now();
  const got = await md5File(path);
  if (got !== md5) {
    renameSync(path, `${path}.bad`);
    throw new Error(`${file.name}: md5 ${got}, expected ${md5} (moved to .bad)`);
  }
  console.log(`${file.name}: md5 OK (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  record.files.push({ name: file.name, size: file.size, md5, mtimeMs: statSync(path).mtimeMs });
  writeFileSync(recordPath, JSON.stringify(record, null, 2));
}
writeFileSync(recordPath, JSON.stringify(record, null, 2));
const total = record.files.reduce((s, f) => s + f.size, 0);
console.log(`All ${record.files.length} files verified, ${(total / 1e9).toFixed(2)} GB.`);
