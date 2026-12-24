// Copyright (c) 2026 Sub Rosa contributors
import type { SpawnSyncReturns } from "node:child_process";

export const DEFAULT_WEB_ROOT: string;
export function discoverWebTestFiles(root: string): string[];
export function partitionWebTestFiles(
  files: string[],
  root: string,
): { standardTests: string[]; moduleMockTests: string[] };
export function runWebTests(
  root: string,
  options?: {
    spawn?: (
      command: string,
      args?: readonly string[],
      opts?: { cwd?: string },
    ) => SpawnSyncReturns<Buffer | string>;
  },
): { status: number };
