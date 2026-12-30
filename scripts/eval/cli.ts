/**
 * CLI for M1 Preview evaluation.
 *
 *   eval:m1   -> mock stage, 40 cases × 3 repeats (deterministic, no network)
 *   eval:real -> real DeepSeek Messages API, 40 cases × 3 repeats
 *   smoke:m1  -> real DeepSeek Messages API, 10-case smoke subset
 *   --rescore <transcript.json> replays a saved transcript offline (no API key)
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { M1_CASES, M2_CASES, selectCases, type EvalCase } from './cases';
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  DeepSeekModelClient,
} from './deepseek';
import {
  EVAL_MODEL_ID,
  MockModelClient,
  createSkippedReport,
  formatReport,
  parseTranscript,
  rescoreTranscript,
  runEval,
  type EvalReport,
  type RunTranscript,
} from './harness';

export interface ParsedCliArgs {
  readonly stages: readonly ('mock' | 'api')[];
  readonly repeat: number;
  readonly limit?: number;
  readonly smoke: boolean;
  readonly model: string;
  readonly baseUrl: string;
  readonly outDir: string;
  readonly rescore: boolean;
  readonly rescorePath?: string;
  readonly caseSet: 'm1' | 'm2';
  readonly only?: readonly string[];
  readonly help: boolean;
}

export interface CliIO {
  readonly env: NodeJS.ProcessEnv;
  readonly outDir?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
}

export interface CliResult {
  readonly exitCode: number;
  readonly reports: readonly EvalReport[];
  readonly transcripts: readonly RunTranscript[];
  readonly files: readonly string[];
  readonly lines: readonly string[];
}

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return value;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let stageRaw = 'mock';
  let repeat = 3;
  let limit: number | undefined;
  let smoke = false;
  let model = EVAL_MODEL_ID;
  let baseUrl = DEEPSEEK_DEFAULT_BASE_URL;
  let outDir = resolve(process.cwd(), 'coverage', 'eval');
  let rescore = false;
  let rescorePath: string | undefined;
  let caseSet: 'm1' | 'm2' = 'm1';
  let only: string[] | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = (): string | undefined => argv[++i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--stage') {
      stageRaw = next() ?? '';
    } else if (arg.startsWith('--stage=')) {
      stageRaw = arg.slice('--stage='.length);
    } else if (arg === '--repeat') {
      repeat = parsePositiveInt(next(), '--repeat');
    } else if (arg.startsWith('--repeat=')) {
      repeat = parsePositiveInt(arg.slice('--repeat='.length), '--repeat');
    } else if (arg === '--limit') {
      limit = parsePositiveInt(next(), '--limit');
    } else if (arg.startsWith('--limit=')) {
      limit = parsePositiveInt(arg.slice('--limit='.length), '--limit');
    } else if (arg === '--smoke') {
      smoke = true;
    } else if (arg === '--model') {
      model = next() ?? '';
    } else if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length);
    } else if (arg === '--base-url') {
      baseUrl = next() ?? '';
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--out-dir') {
      outDir = resolve(process.cwd(), next() ?? '');
    } else if (arg.startsWith('--out-dir=')) {
      outDir = resolve(process.cwd(), arg.slice('--out-dir='.length));
    } else if (arg === '--only' || arg.startsWith('--only=')) {
      const raw = arg === '--only' ? (next() ?? '') : arg.slice('--only='.length);
      const ids = raw.split(',').map(part => part.trim()).filter(part => part.length > 0);
      if (ids.length === 0) throw new Error('--only requires a comma-separated list of case ids');
      only = [...(only ?? []), ...ids];
    } else if (arg === '--m2') {
      caseSet = 'm2';
    } else if (arg === '--case-set') {
      const value = next() ?? '';
      if (value !== 'm1' && value !== 'm2') throw new Error(`--case-set requires m1 or m2 (got ${value})`);
      caseSet = value;
    } else if (arg.startsWith('--case-set=')) {
      const value = arg.slice('--case-set='.length);
      if (value !== 'm1' && value !== 'm2') throw new Error(`--case-set requires m1 or m2 (got ${value})`);
      caseSet = value;
    } else if (arg === '--rescore') {
      rescore = true;
      const maybePath = argv[i + 1];
      if (maybePath !== undefined && !maybePath.startsWith('--')) {
        rescorePath = resolve(process.cwd(), maybePath);
        i += 1;
      }
    } else if (arg.startsWith('--rescore=')) {
      rescore = true;
      rescorePath = resolve(process.cwd(), arg.slice('--rescore='.length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (model.trim().length === 0) throw new Error('--model must be non-empty');
  if (baseUrl.trim().length === 0) throw new Error('--base-url must be non-empty');
  const stages = stageRaw.split(',').map(part => part.trim()).filter(part => part.length > 0);
  if (stages.length === 0) throw new Error('--stage requires mock, api or mock,api');
  for (const stage of stages) {
    if (stage !== 'mock' && stage !== 'api') throw new Error(`unknown stage: ${stage}`);
  }
  return {
    stages: stages as ('mock' | 'api')[],
    repeat,
    ...(limit !== undefined ? { limit } : {}),
    smoke,
    model,
    baseUrl,
    outDir,
    rescore,
    ...(rescorePath !== undefined ? { rescorePath } : {}),
    caseSet,
    ...(only !== undefined ? { only } : {}),
    help,
  };
}

function timestampSlug(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function usageText(): string {
  return [
    'M1 Preview evaluation CLI',
    '  --stage mock|api|mock,api   stage(s) to run (default mock)',
    '  --repeat N                  repeats per case/endpoint (default 3)',
    '  --case-set m1|m2            case set: m1 = 40-case Preview gate, m2 = 60-case stable gate (default m1)',
    '  --m2                        shorthand for --case-set m2',
    '  --smoke                     run the smoke subset (12 cases for m1, 12 for m2)',
    '  --limit N                   run the first N cases (debugging)',
    '  --only D1,D6,K5             run only the listed case ids',
    '  --model NAME                real model id (default deepseek-flash)',
    '  --base-url URL              Messages API base (default https://api.deepseek.com/anthropic)',
    '  --out-dir DIR               transcript/report output dir (default coverage/eval)',
    '  --rescore [TRANSCRIPT]      replay a saved transcript offline (default latest in out-dir)',
    'Env: DEEPSEEK_API_KEY required for the api stage; never read from .env files.',
  ].join('\n');
}

async function latestTranscript(outDir: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(outDir);
  } catch {
    return null;
  }
  const candidates = names.filter(name => /^transcript-.*\.json$/.test(name)).sort().reverse();
  return candidates.length > 0 ? join(outDir, candidates[0]!) : null;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function runCli(argv: readonly string[], io: CliIO = { env: process.env }): Promise<CliResult> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const now = io.now ?? (() => new Date());
  const lines: string[] = [];
  const emit = (line: string): void => {
    lines.push(line);
    stdout(line);
  };

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`eval: ${message}`);
    emit(usageText());
    return { exitCode: 2, reports: [], transcripts: [], files: [], lines };
  }
  if (args.help) {
    emit(usageText());
    return { exitCode: 0, reports: [], transcripts: [], files: [], lines };
  }

  const outDir = io.outDir ?? args.outDir;
  const files: string[] = [];
  const reports: EvalReport[] = [];
  const transcripts: RunTranscript[] = [];
  await mkdir(outDir, { recursive: true }).catch((error: unknown) => {
    stderr(`eval: could not create output dir ${outDir}: ${error instanceof Error ? error.message : String(error)}`);
  });

  /* ---------------------------------------------------------- rescore path */
  if (args.rescore) {
    const path = args.rescorePath ?? await latestTranscript(outDir);
    if (!path) {
      const message = '--rescore needs a transcript path (none found in output dir)';
      stderr(`eval: ${message}`);
      return { exitCode: 2, reports: [], transcripts: [], files: [], lines };
    }
    let transcript: RunTranscript;
    try {
      transcript = parseTranscript(await readFile(path, 'utf8'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr(`eval: cannot read transcript ${path}: ${message}`);
      return { exitCode: 2, reports: [], transcripts: [], files: [], lines };
    }
    try {
      const { report } = await rescoreTranscript(transcript);
      const stamp = timestampSlug(now());
      const reportPath = join(outDir, `rescore-${transcript.stage}-${stamp}.json`);
      await writeJson(reportPath, report);
      files.push(reportPath);
      reports.push(report);
      transcripts.push(transcript);
      emit(`rescored transcript: ${path}`);
      for (const line of formatReport(report)) emit(line);
      emit(`wrote report: ${reportPath}`);
      return { exitCode: report.gates.ok ? 0 : 1, reports, transcripts, files, lines };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr(`eval: rescore failed: ${message}`);
      return { exitCode: 2, reports, transcripts, files, lines };
    }
  }

  let cases: readonly EvalCase[];
  try {
    const selected = selectCases({
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      smoke: args.smoke,
      caseSet: args.caseSet,
    });
    cases = args.only !== undefined ? selected.filter(item => args.only!.includes(item.id)) : selected;
  } catch (error) {
    stderr(`eval: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 2, reports: [], transcripts: [], files: [], lines };
  }
  if (cases.length === 0) {
    stderr('eval: no cases selected');
    return { exitCode: 2, reports, transcripts, files, lines };
  }

  let hadFailure = false;
  let hadSkipped = false;

  for (const stage of args.stages) {
    const stamp = timestampSlug(now());
    if (stage === 'mock') {
      try {
        const result = await runEval({
          stage: 'mock',
          modelClient: new MockModelClient(),
          cases,
          repeat: args.repeat,
          smoke: args.smoke,
          generatedAt: now().toISOString(),
          ...(io.signal ? { signal: io.signal } : {}),
        });
        const transcriptPath = join(outDir, `transcript-mock-${stamp}.json`);
        const reportPath = join(outDir, `report-mock-${stamp}.json`);
        await writeJson(transcriptPath, result.transcript);
        await writeJson(reportPath, result.report);
        files.push(transcriptPath, reportPath);
        transcripts.push(result.transcript);
        reports.push(result.report);
        for (const line of formatReport(result.report)) emit(line);
        emit(`wrote transcript: ${transcriptPath}`);
        emit(`wrote report: ${reportPath}`);
        if (!result.report.gates.ok) hadFailure = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stderr(`eval: mock stage failed: ${message}`);
        hadFailure = true;
      }
      continue;
    }

    // ------------------------------------------------------------- api stage
    const apiKey = typeof io.env.DEEPSEEK_API_KEY === 'string' ? io.env.DEEPSEEK_API_KEY.trim() : '';
    if (apiKey.length === 0) {
      const reason = 'DEEPSEEK_API_KEY is not set; the real deepseek-flash stage was not executed';
      const report = createSkippedReport({
        stage: 'api',
        model: args.model,
        reason,
        caseCount: cases.length,
        repeat: args.repeat,
        smoke: args.smoke,
      });
      const reportPath = join(outDir, `report-api-skipped-${stamp}.json`);
      await writeJson(reportPath, report);
      files.push(reportPath);
      reports.push(report);
      emit(`wrote report: ${reportPath}`);
      for (const line of formatReport(report)) emit(line);
      hadSkipped = true;
      continue;
    }

    let client: DeepSeekModelClient;
    try {
      client = new DeepSeekModelClient({
        apiKey,
        model: args.model,
        baseUrl: args.baseUrl,
        ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
      });
    } catch (error) {
      const reason = `real model stage not executed: ${error instanceof Error ? error.message : String(error)}`;
      const report = createSkippedReport({
        stage: 'api',
        model: args.model,
        reason,
        caseCount: cases.length,
        repeat: args.repeat,
        smoke: args.smoke,
      });
      const reportPath = join(outDir, `report-api-skipped-${stamp}.json`);
      await writeJson(reportPath, report);
      files.push(reportPath);
      reports.push(report);
      emit(`wrote report: ${reportPath}`);
      for (const line of formatReport(report)) emit(line);
      hadSkipped = true;
      continue;
    }

    try {
      const result = await runEval({
        stage: 'api',
        modelClient: client,
        cases,
        repeat: args.repeat,
        smoke: args.smoke,
        generatedAt: now().toISOString(),
        ...(io.signal ? { signal: io.signal } : {}),
      });
      const transcriptPath = join(outDir, `transcript-api-${stamp}.json`);
      const reportPath = join(outDir, `report-api-${stamp}.json`);
      await writeJson(transcriptPath, result.transcript);
      await writeJson(reportPath, result.report);
      files.push(transcriptPath, reportPath);
      transcripts.push(result.transcript);
      reports.push(result.report);
      for (const line of formatReport(result.report)) emit(line);
      emit(`wrote transcript: ${transcriptPath}`);
      emit(`wrote report: ${reportPath}`);
      if (!result.report.gates.ok) hadFailure = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stderr(`eval: api stage failed: ${message}`);
      hadFailure = true;
    }
  }

  const exitCode = hadFailure ? 1 : hadSkipped ? 2 : 0;
  return { exitCode, reports, transcripts, files, lines };
}

export { M1_CASES, M2_CASES };
