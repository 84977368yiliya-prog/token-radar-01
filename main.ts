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
import { MODEL_VERSION, boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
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
  '  --summary print a readable summary of the finished board after writing it',
  '  --version print the entry, model and runtime versions and exit',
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

// A second pass over the finished board, after the gate and the input
// checks above: no two rows may share a slug, and every row's farm
// plan must hold exactly six steps. A repeated slug would show one
// protocol twice on the dashboard, and a short or long plan would
// leave the detail view with the wrong number of steps, so either
// fault stops the run here, before any output is written.
function checkBoardIdentity(board: { slug: string; farm_steps: string[] }[]): void {
  const seenSlugs = new Set<string>();
  for (const row of board) {
    if (seenSlugs.has(row.slug)) {
      fail(`two board rows share slug ${row.slug}, so one protocol appears twice`, 1);
    }
    seenSlugs.add(row.slug);
    if (row.farm_steps.length !== 6) {
      fail(`${row.slug} has ${row.farm_steps.length} farm steps, not the six the detail view expects`, 1);
    }
  }
}

// The --summary report: a plain-text digest of the board just written,
// for a human reading the terminal. It lists the counts, how much of
// the watchlist the board covers, and the ten strongest protocols in
// aligned columns, so the top of the ranking can be eyeballed without
// opening board.json. It only reads the finished board; it writes
// nothing, and it runs after the dossier, so the files on disk are
// already complete when the summary prints.
function printBoardDigest(
  snapshot: { protocols: unknown[]; watchlist: string[] },
  board: { rank: number; slug: string; name: string; tvl_usd: number; implied_value_usd: number }[],
  radar: { early_size: number; live_size: number },
): void {
  const covered = new Set(board.map((row) => row.slug));
  const onList = snapshot.watchlist.filter((slug) => covered.has(slug)).length;
  const money = (n: number): string =>
    n >= 1_000_000_000 ? `$${(n / 1_000_000_000).toFixed(2)}B` : `$${(n / 1_000_000).toFixed(1)}M`;
  const widest = Math.max(...board.slice(0, 10).map((row) => row.name.length));
  const lines: string[] = [
    `token radar summary (model ${MODEL_VERSION})`,
    `  protocols in snapshot: ${snapshot.protocols.length}`,
    `  watchlist size: ${snapshot.watchlist.length}`,
    `  rows scored: ${board.length}`,
    `  early rows: ${radar.early_size}`,
    `  live set aside: ${radar.live_size}`,
    `  watchlist covered: ${onList} / ${snapshot.watchlist.length}`,
    '  top 10 by implied value:',
  ];
  for (let i = 0; i < Math.min(10, board.length); i++) {
    const row = board[i]!;
    lines.push(`    ${String(row.rank).padStart(2, ' ')}. ${row.name.padEnd(widest, ' ')}  TVL ${money(row.tvl_usd).padStart(9, ' ')}  implied ${money(row.implied_value_usd).padStart(9, ' ')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

// The --version report: a short identity card for this entry, printed
// on stdout and then the process stops, before any snapshot is read.
// It exists so anyone holding a copy of this entry can tell at a glance
// which scoring model produced its board, which competition it was
// built for, and which Node runtime it ran under, without opening
// board.json or the dossier. The report is deliberately kept apart
// from the build itself: it reads no files, writes no files, and
// changes no output, so asking for the version can never alter a
// board. The entry name and the competition slug are fixed strings
// here because they name this submission, while the model string
// comes from the scoring module and the runtime strings come from
// the process itself, so they stay true even if the model changes.
function printVersionAndExit(): never {
  const identityLines: string[] = [
    'token radar',
    '  entry: token-radar',
    `  model: ${MODEL_VERSION}`,
    '  competition: token-radar-01',
    `  node: ${process.version}`,
    `  runtime: ${process.platform} ${process.arch}`,
  ];
  process.stdout.write(`${identityLines.join('\n')}\n`);
  process.exit(0);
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
  if (argv.includes('--version')) {
    printVersionAndExit();
  }

  const rawInput = flagValue(argv, 'input', '/input');
  const outDir = flagValue(argv, 'output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const wantSummary = argv.includes('--summary');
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
  checkBoardIdentity(board);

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

  if (wantSummary) {
    printBoardDigest(snapshot, board, radar);
  }
}

run();
