// Token Radar — token-radar-01 entry point.
//
// Reads the sealed DefiLlama snapshot, scores every protocol that still
// records no token, and writes the ranked board, the static dashboard
// data and the judge's dossier into the output directory.
//
// Nothing here reaches the network. The snapshot on disk is the only
// input, and everything the dashboard shows comes from that snapshot
// plus the dashboard and screenshot files copied alongside it.
//
// Run it from the repository root, for example:
//
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|directory>
//
// The output directory comes from --output, then $MAKEFUN_OUTPUT_DIR,
// then /output. The snapshot comes from --input, then /input.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

// Where this file lives, so the dashboard and screenshot folders resolve
// next to it no matter where the command is run from.
const HERE = fileURLToPath(new URL('.', import.meta.url));

// Caps the judge applies to the finished output. They live in one place
// so the dossier call below and the checks in this file cannot drift
// apart when a limit changes.
const TEXT_CAP_BYTES = 65_536;
const SHOT_CAP_COUNT = 4;
const SHOT_CAP_BYTES = 524_288;
const DASHBOARD_CAP_FILES = 400;
const DASHBOARD_CAP_BYTES = 4_194_304;
const MIN_SHOTS = 3;
const SHOT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

// Short usage text for --help. It is printed on stdout and the process
// exits successfully, without touching the snapshot or the output.
const USAGE = [
  'token radar — build the token launch radar board',
  '',
  'usage: node main.ts [--input <snapshot.json|directory>] [--output <directory>]',
  '',
  '  --input   snapshot file, or a directory holding snapshot.json (default /input)',
  '  --output  output directory (default $MAKEFUN_OUTPUT_DIR, else /output)',
  '  --help    print this usage and exit',
  '',
  'Writes board.json, data.js, dashboard/, screenshots/ and dossier.json',
  'into the output directory. The dossier is written last, after the',
  'files it summarises are already in place.',
].join('\n');

// Print a message on stderr and stop with the given exit code. The two
// codes this program uses are 2 for a missing input and 1 for anything
// wrong with the data or the finished board.
function fail(message: string, code: number): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(code);
}

// Read one --name <value> or --name=<value> flag out of the argument
// list, or fall back when the flag is absent. The first occurrence wins.
function flagValue(argv: string[], flag: string, fallback: string): string {
  const prefix = `--${flag}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg: string = argv[i] ?? '';
    if (arg === `--${flag}`) {
      const next = argv[i + 1];
      if (next !== undefined) return next;
    }
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return fallback;
}

// Turn the --input value into a snapshot file path: a value ending in
// .json is already a file, anything else is a directory holding one.
function snapshotFileFor(rawInput: string): string {
  return rawInput.endsWith('.json') ? rawInput : join(rawInput, 'snapshot.json');
}

// Copy the regular files of one asset directory into the output tree,
// skipping dotfiles and anything that is not a plain file. Returns the
// copied names so the caller can count and check them.
function copyAssetDir(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const source = join(from, name);
    if (!statSync(source).isFile()) continue;
    copyFileSync(source, join(to, name));
    copied.push(name);
  }
  return copied;
}

// Sanity checks on the snapshot and the board, on top of the gate in
// lib/model.ts. These catch a bad input before any output is written:
// an empty snapshot, an empty watchlist, an empty board, a board that
// is not sorted by implied value, and two rows sharing one value.
// A tie would make the ranking ambiguous, so it fails the run.
function checkInputs(
  snapshot: { protocols: unknown[]; watchlist: unknown[] },
  board: { implied_value_usd: number }[],
): void {
  if (snapshot.protocols.length === 0) {
    fail('the snapshot lists no protocols, so there is nothing to rank', 1);
  }
  if (snapshot.watchlist.length === 0) {
    fail('the snapshot watchlist is empty, so the floor board is empty', 1);
  }
  if (board.length === 0) {
    fail('the model scored no rows from this snapshot', 1);
  }
  const seen = new Set<number>();
  for (let i = 0; i < board.length; i++) {
    const value = board[i]!.implied_value_usd;
    if (i > 0 && value > board[i - 1]!.implied_value_usd) {
      fail(`row ${i + 1} outranks row ${i} on implied value, so the board is not sorted`, 1);
    }
    if (seen.has(value)) {
      fail(`two rows share implied value ${value}, so the ranking has a tie`, 1);
    }
    seen.add(value);
  }
}

// The whole build, in order: read the snapshot, score it, refuse a bad
// board, write the board and the dashboard data, copy the assets, then
// write the dossier last so it summarises the finished output.
function run(): void {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const rawInput = flagValue(argv, 'input', '/input');
  const outDir = flagValue(argv, 'output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const snapshotPath = snapshotFileFor(rawInput);
  if (!existsSync(snapshotPath)) {
    fail(`no snapshot at ${snapshotPath}: pass --input <snapshot.json|directory> or mount the sealed /input`, 2);
  }

  const snapshot = parseSnapshot(readFileSync(snapshotPath, 'utf8'));
  const { board, radar } = buildRadar(snapshot);
  const issue = boardIssue(board, snapshot);
  if (issue !== null) {
    fail(`the model wrote a board the gate refuses: ${issue}`, 1);
  }
  checkInputs(snapshot, board);

  mkdirSync(outDir, { recursive: true });
  const boardPath = join(outDir, 'board.json');
  const dataPath = join(outDir, 'data.js');
  const dossierPath = join(outDir, 'dossier.json');
  writeFileSync(boardPath, `${JSON.stringify({ rows: board })}\n`);
  writeFileSync(dataPath, dataScript(radar));

  const dashboardNames = copyAssetDir(join(HERE, 'dashboard'), join(outDir, 'dashboard'));
  const shotNames = copyAssetDir(join(HERE, 'screenshots'), join(outDir, 'screenshots'));
  if (shotNames.length < MIN_SHOTS) {
    fail(`screenshots/ holds ${shotNames.length} image${shotNames.length === 1 ? '' : 's'}: hand in ${MIN_SHOTS}, the board, a detail view and a filtered view`, 1);
  }
  for (const name of shotNames) {
    if (!SHOT_NAME.test(name)) {
      fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`, 1);
    }
  }

  // Dossier last: it is built from the finished output directory, so
  // every file it describes has to be in place before this call.
  writeFileSync(
    dossierPath,
    buildDossier(outDir, {
      text_max_bytes: TEXT_CAP_BYTES,
      screenshots: { max: SHOT_CAP_COUNT, max_bytes: SHOT_CAP_BYTES },
      dashboard: { max_files: DASHBOARD_CAP_FILES, max_bytes: DASHBOARD_CAP_BYTES },
    }),
  );

  process.stdout.write(
    `radar-2 scored ${snapshot.protocols.length} protocols (${snapshot.watchlist.length} on the watchlist): ${board.length} rows, ${radar.early_size} early, ${radar.live_size} live set aside\n` +
      `radar-2 wrote ${boardPath}, ${dataPath}, dashboard/ (${dashboardNames.length} files), screenshots/ (${shotNames.length} images) and ${dossierPath}\n`,
  );
}

run();
