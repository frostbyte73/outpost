export interface BenchBug { title: string; file: string; startLine?: number; endLine?: number; body: string }

export interface BenchCase {
  id: string;
  repo: string;
  repoPath: string;
  prUrl: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  createdAt: number;
  bug: BenchBug;
  context: { goal?: string; spec?: string; implPlan?: string };
}

export interface DroppedCase { id: string; prUrl: string; reason: string }

export interface CasesFile { cases: BenchCase[]; dropped: DroppedCase[] }

export interface ReviewIssue { severity: 'error' | 'warn' | 'info'; file?: string; line?: number; comment: string }

export interface CatchVerdict { caught: boolean; matchedIssueIndex: number | null; reason: string }

export interface CaseAttempt {
  caseId: string;
  attempt: number;
  status: 'ok' | 'error';
  error?: string;
  summary?: string;
  issues: ReviewIssue[];
  verdict?: CatchVerdict;
  costUsd: number;
  durationMs: number;
}

export interface BenchRun {
  id: string;
  label: string;
  skillSha: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  attempts: CaseAttempt[];
}
