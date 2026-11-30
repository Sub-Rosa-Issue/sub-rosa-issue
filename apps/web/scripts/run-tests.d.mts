export const DEFAULT_WEB_ROOT: string;

export function discoverWebTestFiles(rootDir?: string): string[];

export function partitionWebTestFiles(
  files: string[],
  rootDir?: string,
): { standardTests: string[]; moduleMockTests: string[] };

export function runWebTests(
  rootDir?: string,
  options?: { spawn?: unknown },
): {
  status: number;
  files: string[];
  standardTests: string[];
  moduleMockTests: string[];
};
