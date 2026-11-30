// Copyright (c) 2026 Sub Rosa contributors
// Guarded output writing for the receipt CLI.
//
// A receipt is written to an exclusively created temporary file next to the
// destination and then published with a single atomic filesystem operation, so
// a failed or interrupted write never leaves a half-written receipt and never
// touches an existing file.
//
// Publishing without `--force` uses `link(2)` (a hard link) rather than checking
// for the destination and then renaming. The check-then-rename pair is racy: a
// second writer can create a non-empty target between the two steps, and the
// rename would silently replace that file. `link` fails atomically with `EEXIST`
// if the target already exists, so no concurrent writer can be clobbered.
//
// An existing destination is never replaced without `--force`, even when it is
// empty (0 bytes): its mere existence makes `link` fail with `EEXIST`. Use
// `--force` to overwrite an existing receipt (empty or not) via atomic `rename`.

import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

/** Largest receipt the CLI will write to disk. */
export const MAX_OUTPUT_FILE_SIZE = 10 * 1024 * 1024; // 10 MiB

/** How many name collisions to tolerate before giving up on creating a temp file. */
const TEMP_CREATE_ATTEMPTS = 32;

export interface WriteOutputOptions {
  /** Replace an existing output file instead of refusing it. */
  force?: boolean;
  /** Override the output size cap (bytes). */
  maxBytes?: number;
}

interface TempFile {
  path: string;
  fd: number;
}

/**
 * Create a fresh temporary file beside the destination with O_CREAT | O_EXCL
 * (`'wx'`). Exclusive creation means a name collision fails instead of
 * truncating whatever already occupies that name; collisions are retried with
 * a new name until one is created.
 */
function createTempFile(filePath: string): TempFile {
  const directory = dirname(filePath) || ".";
  const name = basename(filePath);

  for (let attempt = 0; attempt < TEMP_CREATE_ATTEMPTS; attempt++) {
    const suffix = randomBytes(6).toString("hex");
    const path = join(directory, `.${name}.tmp-${process.pid}-${suffix}`);
    try {
      const fd = openSync(path, "wx", 0o600);
      return { path, fd };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }

  throw new Error(
    `Could not create a temporary file for "${filePath}" after ${TEMP_CREATE_ATTEMPTS} attempts.`,
  );
}

/**
 * Publish `tempPath` at `filePath` without clobbering an existing target.
 *
 * Uses `link(2)`, which either creates the target atomically or fails with
 * `EEXIST` if the path already exists. This closes the check-then-rename race:
 * there is no window in which another writer's file can appear and be lost. On
 * a filesystem without hard-link support the link fails and we surface the error
 * rather than fall back to a clobbering rename.
 */
function publishNewFile(tempPath: string, filePath: string): void {
  try {
    linkSync(tempPath, filePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Output file "${filePath}" already exists. Use --force to overwrite.`,
      );
    }
    throw e;
  }
}

/**
 * Write `data` to `filePath` through an exclusively created temporary file.
 *
 * The temporary file is removed on every failure path, including a failure to
 * flush or to publish it into place, and an existing destination is left exactly
 * as it was. Without `force` the destination is published atomically only when
 * it did not exist; an existing destination of any size (including an empty
 * file) is refused. With `force` the destination is replaced atomically via
 * `rename(2)` once the new file is complete.
 */
export function writeOutputFile(
  filePath: string,
  data: string,
  options: WriteOutputOptions = {},
): void {
  const force = options.force ?? false;
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_FILE_SIZE;
  const payload = Buffer.from(data, "utf8");

  if (payload.byteLength > maxBytes) {
    throw new Error(`Refusing to write ${payload.byteLength} bytes; the limit is ${maxBytes} bytes.`);
  }

  let temp: TempFile | undefined;
  let fdOpen = false;
  try {
    temp = createTempFile(filePath);
    fdOpen = true;

    // writeSync may perform a short write on a regular file; keep going until
    // the whole payload has landed.
    let written = 0;
    while (written < payload.byteLength) {
      written += writeSync(temp.fd, payload, written, payload.byteLength - written);
    }
    fsyncSync(temp.fd);
    closeSync(temp.fd);
    fdOpen = false;

    if (force) {
      // Atomic replace: a single rename swaps the directory entry.
      renameSync(temp.path, filePath);
      temp = undefined; // the temporary name no longer exists
    } else {
      // Atomic no-clobber: the target name now points at the same inode as the
      // temp file; the finally block removes the leftover temp name.
      publishNewFile(temp.path, filePath);
    }
  } finally {
    if (temp) {
      if (fdOpen) {
        try { closeSync(temp.fd); } catch { /* fd already unusable */ }
      }
      try { unlinkSync(temp.path); } catch { /* temp already gone */ }
    }
  }
}
