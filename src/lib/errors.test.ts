import { describe, expect, it } from "vitest";
import { boundedRead, getErrorCode, isPrismaErrorCode, PingufunkError } from "./errors";
import { InvalidDownloadInputError, UnsafeDownloadPathError } from "./download-paths";
import { SourceAdmissionError } from "./source-admission";
import { EnqueueConflictError, EnqueueRequestError } from "./enqueue-request";
import { JobSpecError } from "./job-spec";
import { DownloadReadError } from "./download-read";
import { CredentialConfigurationError } from "./credential-settings";
import { SettingConfigurationError } from "./settings-schema";
import { NotificationFormatError } from "./notification-formats";
import { safeTransferErrorCode, SourceDownloadError } from "./download-failure";

describe("PingufunkError hierarchy, isPrismaErrorCode, and boundedRead (E4.1)", () => {
  it("constructs PingufunkError subclasses with consistent code, httpStatus, retryable, and safeMessage", () => {
    const cause = new Error("root-cause");
    const custom = new PingufunkError("Internal detail", {
      code: "CUSTOM_ERR",
      httpStatus: 422,
      retryable: true,
      safeMessage: "Safe user message",
      cause,
    });
    expect(custom).toBeInstanceOf(Error);
    expect(custom).toBeInstanceOf(PingufunkError);
    expect(custom.name).toBe("PingufunkError");
    expect(custom.code).toBe("CUSTOM_ERR");
    expect(custom.httpStatus).toBe(422);
    expect(custom.retryable).toBe(true);
    expect(custom.safeMessage).toBe("Safe user message");
    expect(custom.cause).toBe(cause);

    const cases: Array<[PingufunkError, number, string]> = [
      [new InvalidDownloadInputError("bad input"), 400, "INVALID_DOWNLOAD_INPUT"],
      [new UnsafeDownloadPathError("bad path"), 409, "UNSAFE_DOWNLOAD_PATH"],
      [new SourceAdmissionError(), 409, "SOURCE_ADMISSION_CHANGED"],
      [new EnqueueRequestError("too big", 413), 413, "ENQUEUE_REQUEST_ERROR"],
      [new EnqueueConflictError(), 409, "ENQUEUE_CONFLICT"],
      [new JobSpecError(), 400, "INVALID_JOB_SPEC"],
      [new DownloadReadError(), 400, "INVALID_DOWNLOAD_READ"],
      [new CredentialConfigurationError(), 503, "CREDENTIAL_CONFIG_ERROR"],
      [new SettingConfigurationError("download.path"), 500, "SETTING_CONFIG_ERROR"],
      [new NotificationFormatError("bad format"), 400, "NOTIFICATION_FORMAT_ERROR"],
      [new SourceDownloadError("failed"), 502, "SOURCE_DOWNLOAD_ERROR"],
    ];

    for (const [err, expectedStatus, expectedCode] of cases) {
      expect(err).toBeInstanceOf(PingufunkError);
      expect(err.httpStatus).toBe(expectedStatus);
      expect(err.code).toBe(expectedCode);
      expect(err.safeMessage.length).toBeGreaterThan(0);
    }
  });

  it("matches Prisma error codes safely and never throws on primitives or hostile getters", () => {
    expect(isPrismaErrorCode({ code: "P2002" }, "P2002")).toBe(true);
    expect(isPrismaErrorCode({ code: "P2025" }, ["P2002", "P2025"])).toBe(true);
    expect(isPrismaErrorCode({ code: "P2025" }, "P2002")).toBe(false);
    expect(isPrismaErrorCode(null, "P2002")).toBe(false);
    expect(isPrismaErrorCode("P2002", "P2002")).toBe(false);
    expect(isPrismaErrorCode({ code: 2002 }, "P2002")).toBe(false);

    const hostile = Object.defineProperty({}, "code", {
      get() {
        throw new Error("getter exploded");
      },
    });
    expect(getErrorCode(hostile)).toBeNull();
    expect(isPrismaErrorCode(hostile, "P2002")).toBe(false);
    expect(safeTransferErrorCode({ cause: { code: "P2034" } })).toBe("P2034");
    expect(safeTransferErrorCode(hostile)).toBe("UNKNOWN");
  });

  it("resolves fast reads and rejects stalled reads with retryable 503 PingufunkError", async () => {
    await expect(boundedRead(async () => "ok", 100)).resolves.toBe("ok");

    let caught: unknown;
    try {
      await boundedRead(() => new Promise<string>(() => {}), 25, "Custom timeout");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PingufunkError);
    expect(caught).toMatchObject({
      code: "READ_TIMEOUT",
      httpStatus: 503,
      retryable: true,
      message: "Custom timeout",
    });
  });
});
