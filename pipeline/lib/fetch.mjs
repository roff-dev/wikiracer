// fetch with a connect timeout and retries, for the map pipeline's calls to Wikimedia.
//
// A refresh run talks to dumps.wikimedia.org and its mirror, which now and then don't answer
// for a minute or two. These helpers retry those moments and tell them apart from real answers:
// `Unreachable` means no host gave a usable answer at all, so trying again later is the fix.

// Thrown when every attempt at every host failed with a network error, a timeout, a 5xx or a 429.
export class Unreachable extends Error {
  name = 'Unreachable';
}

export const retryable = (status) => status >= 500 || status === 429;

// fetch(url, init), retried on thrown errors and retryable statuses. The timeout covers the wait
// for the response headers only, so a long download isn't cut off. Returns the last response
// (whatever its status) once there is one worth returning; throws the last error if every
// attempt threw.
export async function fetchRetry(url, init = {}, {
  waits = [15_000, 60_000, 240_000],
  timeoutMs = 30_000,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= waits.length;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs);
    let why;
    try {
      const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
      if (!retryable(res.status) || last) return res;
      await res.body?.cancel();
      why = `${res.status}`;
    } catch (e) {
      if (last) throw e;
      why = describe(e);
    } finally {
      clearTimeout(timer);
    }
    log(`  ${url}: ${why}; trying again in ${waits[attempt] / 1000} s`);
    await sleep(waits[attempt]);
  }
}

// GET a text file from the first host that answers it, as `path` under each host's base URL.
// A host that turns out unreachable is skipped for the rest of the process. Throws Unreachable
// if no host answered at all, or a plain Error if one answered with a real error (a 404, say).
export function textFetcher(hosts, opts = {}) {
  const down = new Set();
  return async function getText(path) {
    const errors = [];
    let answered = false;
    for (const { name, base } of hosts) {
      if (down.has(name)) { errors.push(`${name} unreachable earlier`); continue; }
      let res;
      try {
        res = await fetchRetry(`${base}/${path}`, {}, opts);
      } catch (e) {
        down.add(name);
        errors.push(`${name}: ${describe(e)}`);
        continue;
      }
      if (res.ok) return res.text();
      await res.body?.cancel();
      errors.push(`${res.status} from ${name}`);
      if (retryable(res.status)) down.add(name);
      else answered = true;
    }
    const msg = `${path || 'run list'}: ${errors.join('; ')}`;
    throw answered ? new Error(msg) : new Unreachable(msg);
  };
}

// fetch's own TypeError says only "fetch failed"; the cause has the code (ETIMEDOUT and so on)
export function describe(e) {
  const c = e?.cause;
  const detail = c?.code ?? c?.errors?.[0]?.code ?? c?.message;
  return detail ? `${e.message} (${detail})` : e?.message ?? String(e);
}
