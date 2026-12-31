import { NextResponse } from "next/server";
import { withApiHandler } from "@/lib/api-handler";
import {
  createBackupDownloadStream,
  createOnlineSqliteBackup,
  type OnlineSqliteBackupHandle,
} from "@/server/sqlite-backup";

export const dynamic = "force-dynamic";

/**
 * Consistent online SQLite database backup download (`GET /api/system/backup`).
 * Protected by Web-UI auth (`src/proxy.ts`). Returns HTTP 400 on PostgreSQL pointing to `pg_dump`.
 * Temporary backup files live only until stream completion/close/cancel/error (never unlinked early).
 */
export const GET = withApiHandler(
  {
    scope: "SystemBackup",
    errorMessage: "Online-Datenbank-Backup konnte nicht erstellt werden.",
  },
  async () => {
    const handle: OnlineSqliteBackupHandle = await createOnlineSqliteBackup();
    try {
      const stream = createBackupDownloadStream(handle);
      return new NextResponse(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.sqlite3",
          "Content-Disposition": `attachment; filename="${handle.fileName}"`,
          "Content-Length": String(handle.sizeBytes),
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      await handle.cleanup();
      throw error;
    }
  }
);
