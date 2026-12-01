import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Metric {
  covered: number;
  total: number;
  pct: number;
}

export interface ProjectCoverage {
  name: string;
  label: string;
  available: boolean;
  lines?: Metric;
  branches?: Metric;
  functions?: Metric | null;
}

export interface CoverageSummary {
  generatedAt: string;
  commit: string | null;
  total: { lines: Metric; branches: Metric } | null;
  projects: ProjectCoverage[];
}

declare const data: CoverageSummary | null;
export { data };

// Written by docs/scripts/coverage-report.mjs; absent until coverage has been run.
const summaryFile = fileURLToPath(new URL('../public/coverage/summary.json', import.meta.url));

export default {
  watch: ['../public/coverage/summary.json'],
  load(): CoverageSummary | null {
    if (!existsSync(summaryFile)) return null;
    return JSON.parse(readFileSync(summaryFile, 'utf8')) as CoverageSummary;
  },
};
