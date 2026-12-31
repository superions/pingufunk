import { ensureOwnedDirectory } from "@/lib/download-paths";
import { emitQueueUpdated } from "@/lib/live-events";
import type { WorkerLease } from "./worker-lease";
import * as fs from "fs/promises";
import { constants } from "fs";
import { randomUUID } from "node:crypto";
import * as path from "path";

/** Publish a finished transfer without inspecting or rewriting its media content. */
export async function completeDownload(
  id: string,
  filePath: string,
  lease: WorkerLease
): Promise<number> {
  lease.checkTransfer();
  const stats = await fs.lstat(filePath);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size <= 0)
    throw new Error("Invalid completed media file");
  // A statement timeout must not leave an unacknowledged autocommit write queued
  // on a suspended connection. Commit only after the verified write returned.
  // A lost COMMIT acknowledgement can still be ambiguous; reconcile by reading
  // the durable row on the next wakeup, never by redownloading or provider fallback.
  await lease.mutate(async (tx) => {
    lease.checkTransfer();
    await tx.download.update({
      where: { id },
      data: {
        status: "completed",
        progress: 100,
        size: stats.size,
        filePath,
        completedAt: new Date(),
        mediaValidation: null,
      },
    });
  });
  emitQueueUpdated("completed");
  return stats.size;
}

/**
 * Move a finished file into its private job folder.
 *
 * The folder was created when the download started, but *arr apps remove the
 * imported file from the category folder while later downloads are still
 * running, and delete the folder once it is empty -- so it is re-created
 * right before the move. That still leaves a moment between mkdir and link;
 * if an import deletes the folder in exactly that instant, the ENOENT is
 * answered with one more re-create and retry. A missing SOURCE file also
 * surfaces as ENOENT and fails the retry identically, which is correct.
 */
export async function moveIntoJobDir(
  sourcePath: string,
  targetPath: string,
  tempJobDir: string,
  basePath: string,
  categoryDir: string,
  jobDir: string
): Promise<void> {
  if (path.dirname(path.resolve(sourcePath)) !== path.resolve(tempJobDir)) {
    throw new Error("Download result is outside its temporary job directory");
  }
  const sourceStat = await fs.lstat(sourcePath);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error("Download result is not a regular job file");
  }
  const ensureTarget = async () => {
    await ensureOwnedDirectory(basePath, categoryDir);
    await ensureOwnedDirectory(categoryDir, jobDir);
  };
  await ensureTarget();
  const move = async () => {
    try {
      // link creates the target without replacing an existing file or symlink.
      await fs.link(sourcePath, targetPath);
    } catch (error) {
      // Cross-device moves and filesystems without hard-link support (e.g. SMB/CIFS/NFS)
      // stage into a hidden sibling temp file first and rename atomically so Sonarr/Radarr
      // never observe a half-copied media file at `targetPath`.
      if (
        !["EXDEV", "EPERM", "EOPNOTSUPP", "ENOTSUP", "EACCES"].includes(
          (error as NodeJS.ErrnoException).code ?? ""
        )
      ) {
        throw error;
      }
      const assertTargetAbsent = async () => {
        const targetExists = await fs.lstat(targetPath).then(
          () => true,
          (statErr: NodeJS.ErrnoException) => {
            if (statErr.code === "ENOENT") return false;
            throw statErr;
          }
        );
        if (targetExists) {
          throw Object.assign(new Error(`Target already exists: ${targetPath}`), {
            code: "EEXIST",
          });
        }
      };
      // Fail fast before copying multi-GB payloads when `targetPath` already exists.
      await assertTargetAbsent();
      const stagingTarget = path.join(jobDir, `.${path.basename(targetPath)}.tmp-${randomUUID()}`);
      try {
        await fs.copyFile(sourcePath, stagingTarget, constants.COPYFILE_EXCL);
        try {
          // On standard cross-device POSIX moves (EXDEV), `stagingTarget` and `targetPath` share
          // the destination filesystem so `link` gives kernel-atomic visibility + EEXIST protection.
          await fs.link(stagingTarget, targetPath);
          await fs.unlink(stagingTarget).catch(() => {});
        } catch (publishError) {
          const publishCode = (publishError as NodeJS.ErrnoException).code ?? "";
          if (!["EPERM", "EOPNOTSUPP", "ENOTSUP", "EACCES"].includes(publishCode)) {
            throw publishError;
          }
          // Destination FS prohibits hard links (e.g. SMB/CIFS without Unix extensions):
          // re-verify absence immediately before atomic `rename` to minimize the window.
          await assertTargetAbsent();
          await fs.rename(stagingTarget, targetPath);
        }
      } catch (copyError) {
        await fs.unlink(stagingTarget).catch(() => {});
        throw copyError;
      }
    }
    await fs.unlink(sourcePath);
  };
  try {
    await move();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await ensureTarget();
    await move();
  }
}
