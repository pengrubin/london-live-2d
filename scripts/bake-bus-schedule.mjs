// Bake TfL bus stop sequences and timetables into data/bus-schedule/.
//
//   node scripts/bake-bus-schedule.mjs            # every bus line (~675 lines, ~2,700 requests)
//   node scripts/bake-bus-schedule.mjs 18 N18     # only these lines
//
// Output (gitignored; copy to ~/bus-archive/bus-schedule/ after a full run):
//   data/bus-schedule/stops/<line>.json       ordered stops per direction, with NaPTAN id + lat/lon
//   data/bus-schedule/timetables/<line>.json  departures per day type × cumulative run minutes per stop
//   data/bus-schedule/manifest.json           bakedAt, per-line status, request count
//
// Why this exists: BODS SIRI-VM gives GPS fixes with only origin/destination stop ids; TfL
// publishes no train/bus coordinates but does publish, per line and direction, the stop order
// (`Route/Sequence`) and the public timetable (`Timetable/{fromStop}`). Together they turn a fix
// into "between stop n and n+1, scheduled there at hh:mm" — the input for headway, EWT and
// punctuality work. See 04-stats/notes/waiting-time-literature.md for the TfL QSI formulas.
//
// Reads TFL_APP_KEY from backend/.env (override the path with ENV_FILE=… for worktrees). The key
// goes into the query string only; it is never logged, and TfL error bodies (which echo the key)
// are never printed.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'data', 'bus-schedule');
const ENV_FILE = process.env.ENV_FILE ?? join(ROOT, 'backend/.env');

const env = Object.fromEntries(
  readFileSync(ENV_FILE, 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => l.split('=', 2).map((s) => s.trim())),
);
const KEY = env.TFL_APP_KEY;
if (!KEY) throw new Error(`TFL_APP_KEY missing from ${ENV_FILE}`);

const TFL_BASE_URL = 'https://api.tfl.gov.uk';
/** TfL allows 500 req/min with a key; 150 ms spacing keeps a full bake at ~400/min with headroom. */
const REQUEST_GAP_MS = 150;
/** 429/5xx are retried with doubling backoff starting here. */
const RETRY_BASE_MS = 2_000;
const MAX_RETRIES = 4;
const DIRECTIONS = ['inbound', 'outbound'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let requestCount = 0;

/** GET a TfL path. Returns null on 404 (line/direction has no data); throws on other failures. */
async function tfl(path) {
  const sep = path.includes('?') ? '&' : '?';
  for (let attempt = 0; ; attempt++) {
    requestCount++;
    const res = await fetch(`${TFL_BASE_URL}${path}${sep}app_key=${KEY}`);
    await sleep(REQUEST_GAP_MS);
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_RETRIES) throw new Error(`TfL ${res.status} for ${path}`);
    await sleep(RETRY_BASE_MS * 2 ** attempt);
  }
}

// ── Route/Sequence → compact stop sequences ──────────────────────────────────────────────

function compactStop(s) {
  return {
    id: s.id,
    name: s.name,
    lat: s.lat,
    lon: s.lon,
    ...(s.stopLetter ? { letter: s.stopLetter } : {}),
    ...(s.towards ? { towards: s.towards } : {}),
  };
}

function compactSequence(seq) {
  return {
    direction: seq.direction,
    // Branches: a line with short-workings or a loop has several; branchId + next/prev link them.
    branches: seq.stopPointSequences.map((b) => ({
      branchId: b.branchId,
      next: b.nextBranchIds,
      prev: b.prevBranchIds,
      stops: b.stopPoint.map(compactStop),
    })),
    // Every complete run pattern as an ordered NaPTAN list; the longest is the full route.
    routes: seq.orderedLineRoutes.map((r) => ({ name: r.name, ids: r.naptanIds })),
  };
}

// ── Timetable → compact departures × intervals ───────────────────────────────────────────

const hm = (t) => `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;

function compactTimetable(tt) {
  return {
    departureStopId: tt.timetable.departureStopId,
    routes: tt.timetable.routes.map((r) => ({
      // intervals[intervalId] = [[stopId, cumulative minutes from the departure stop], …]
      intervals: r.stationIntervals.map((si) => si.intervals.map((i) => [i.stopId, i.timeToArrival])),
      schedules: r.schedules.map((s) => ({
        name: s.name, // "Monday to Thursday", "Friday", "Saturday", "Sunday", …
        // journeys = [["05:45", intervalId], …] at the departure stop, in timetable order
        journeys: s.knownJourneys.map((j) => [hm(j), j.intervalId]),
        periods: (s.periods ?? []).map((p) => ({
          type: p.type,
          from: hm(p.fromTime),
          to: hm(p.toTime),
          ...(p.frequency
            ? { everyMin: [p.frequency.highestFrequency, p.frequency.lowestFrequency] }
            : {}),
        })),
      })),
    })),
  };
}

/** The first stop of the longest route pattern — the departure stop TfL's Timetable call wants. */
function departureStopFor(seq) {
  const longest = seq.routes.reduce((a, b) => (b.ids.length > a.ids.length ? b : a));
  return longest.ids[0];
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────

async function bakeLine(lineId) {
  const stops = {};
  const timetables = {};
  const timetableErrors = {};
  for (const direction of DIRECTIONS) {
    const raw = await tfl(`/Line/${encodeURIComponent(lineId)}/Route/Sequence/${direction}`);
    if (!raw || raw.stopPointSequences.length === 0) continue; // one-directional lines return 404 or empty
    const seq = compactSequence(raw);
    stops[direction] = seq;
    const from = departureStopFor(seq);
    try {
      const tt = await tfl(`/Line/${encodeURIComponent(lineId)}/Timetable/${encodeURIComponent(from)}`);
      if (tt?.timetable) timetables[direction] = compactTimetable(tt);
    } catch (err) {
      // A timetable TfL cannot serve (e.g. 400 for an out-of-area departure stop on route 467)
      // must not lose the stop sequence; the gap is recorded in the manifest instead.
      timetableErrors[direction] = err.message;
    }
  }
  return { stops, timetables, timetableErrors };
}

// TfL line ids are lower-case ("n18"); BODS LineRef and our trace keys are upper-case ("N18").
// Files are named with the TfL id; upper-case it when joining against traces.
const only = process.argv.slice(2).map((id) => id.toLowerCase());
const allLines = (await tfl('/Line/Mode/bus')).map((l) => l.id);
const targets = only.length ? allLines.filter((id) => only.includes(id)) : allLines;
const unknown = only.filter((id) => !allLines.includes(id));
if (unknown.length) console.warn(`not TfL bus lines, skipped: ${unknown.join(' ')}`);

mkdirSync(join(OUT, 'stops'), { recursive: true });
mkdirSync(join(OUT, 'timetables'), { recursive: true });
const bakedAt = new Date().toISOString();
// A partial run (`… 18 N18`) updates only those lines; entries from earlier runs are kept, each
// line's own bakedAt lives in its files.
const manifestPath = join(OUT, 'manifest.json');
const previousLines = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')).lines : {};
const manifest = { bakedAt, lines: { ...previousLines }, requestCount: 0 };

for (const [n, lineId] of targets.entries()) {
  try {
    const { stops, timetables, timetableErrors } = await bakeLine(lineId);
    const dirs = Object.keys(stops);
    const stopCount = Object.fromEntries(
      dirs.map((d) => [d, Math.max(...stops[d].routes.map((r) => r.ids.length))]),
    );
    const journeyCount = Object.fromEntries(
      Object.entries(timetables).map(([d, t]) => [
        d,
        Object.fromEntries(t.routes.flatMap((r) => r.schedules.map((s) => [s.name, s.journeys.length]))),
      ]),
    );
    writeFileSync(join(OUT, 'stops', `${lineId}.json`), JSON.stringify({ lineId, bakedAt, ...stops }));
    writeFileSync(
      join(OUT, 'timetables', `${lineId}.json`),
      JSON.stringify({ lineId, bakedAt, ...timetables }),
    );
    manifest.lines[lineId] = {
      ok: true,
      directions: dirs,
      stops: stopCount,
      journeys: journeyCount,
      ...(Object.keys(timetableErrors).length ? { timetableErrors } : {}),
    };
    console.log(`${n + 1}/${targets.length} ${lineId}: ${dirs.map((d) => `${d} ${stopCount[d]} stops`).join(', ') || 'no sequence'}`);
  } catch (err) {
    // err.message carries only status + path (never a response body), so it is safe to print.
    manifest.lines[lineId] = { ok: false, error: err.message };
    console.error(`${n + 1}/${targets.length} ${lineId}: FAILED ${err.message}`);
  }
}

manifest.requestCount = requestCount;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
const failed = Object.values(manifest.lines).filter((l) => !l.ok).length;
console.log(`done: ${targets.length - failed} ok, ${failed} failed, ${requestCount} requests → ${OUT}`);
