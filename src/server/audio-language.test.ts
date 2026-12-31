import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createJobSpec } from "@/lib/job-spec";
import type { WorkerLease } from "./worker-lease";

const mocks = vi.hoisted(() => ({ read: vi.fn(), correct: vi.fn() }));
vi.mock("./bounded-process", () => ({ readBoundedProcess: mocks.read }));
vi.mock("@/transports/ffmpeg", () => ({ correctAudioTrackLanguage: mocks.correct }));

import { correctAudioLanguage } from "./audio-language";

const sourceUrl = "https://example.invalid/synthetic.mp4";
const germanJobSpec = createJobSpec({ url: sourceUrl, audioLanguage: "de" });
let root: string;
let file: string;
let controller: AbortController;
let lease: WorkerLease;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "pingufunk-audio-language-"));
  file = path.join(root, "download.mp4");
  await writeFile(file, "original bytes");
  controller = new AbortController();
  lease = {
    signal: controller.signal,
    checkTransfer: () => controller.signal.throwIfAborted(),
  } as WorkerLease;
  mocks.read.mockReset().mockResolvedValue({
    state: "ok",
    output: JSON.stringify({ streams: [{ tags: { language: "und" } }] }),
  });
  mocks.correct.mockReset().mockImplementation(async (_input: string, output: string) => {
    await writeFile(output, "copied with corrected label");
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it.each(["und", "eng", undefined])(
  "losslessly tags single track marked %s directly from frozen JobSpec without network re-check",
  async (language) => {
    const fetchSpy = vi.fn(() => {
      throw new Error("Network forbidden during post-download audio tagging");
    });
    vi.stubGlobal("fetch", fetchSpy);
    try {
      mocks.read.mockResolvedValue({
        state: "ok",
        output: JSON.stringify({ streams: [language ? { tags: { language } } : {}] }),
      });
      await correctAudioLanguage(file, root, sourceUrl, germanJobSpec, lease);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mocks.correct).toHaveBeenCalledOnce();
      expect(mocks.correct).toHaveBeenCalledWith(file, expect.any(String), "deu", lease.signal);
      expect(await readFile(file, "utf8")).toBe("copied with corrected label");
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

it("tags non-German single-track audio from frozen JobSpec (e.g. fr -> fra) and skips null/multi/und", async () => {
  await correctAudioLanguage(
    file,
    root,
    sourceUrl,
    createJobSpec({ url: sourceUrl, audioLanguage: "fr" }),
    lease
  );
  expect(mocks.correct).toHaveBeenCalledOnce();
  expect(mocks.correct).toHaveBeenCalledWith(file, expect.any(String), "fra", lease.signal);
  expect(await readFile(file, "utf8")).toBe("copied with corrected label");

  mocks.read.mockClear();
  mocks.correct.mockClear();
  await writeFile(file, "original bytes");

  await correctAudioLanguage(file, root, sourceUrl, null, lease);
  await correctAudioLanguage(
    file,
    root,
    sourceUrl,
    createJobSpec({ url: sourceUrl, audioLanguage: "multi" }),
    lease
  );
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.correct).not.toHaveBeenCalled();
  expect(await readFile(file, "utf8")).toBe("original bytes");
});

it.each([
  ["already German (deu)", [{ tags: { language: "deu" } }], germanJobSpec],
  ["already German (ger)", [{ tags: { language: "ger" } }], germanJobSpec],
  [
    "already French (fre)",
    [{ tags: { language: "fre" } }],
    createJobSpec({ url: sourceUrl, audioLanguage: "fr" }),
  ],
  [
    "multiple audio tracks",
    [{ tags: { language: "und" } }, { tags: { language: "deu" } }],
    germanJobSpec,
  ],
  ["no audio tracks", [], germanJobSpec],
  ["invalid track information", [null], germanJobSpec],
])("leaves %s unchanged", async (_description, streams, spec) => {
  mocks.read.mockResolvedValue({ state: "ok", output: JSON.stringify({ streams }) });
  await correctAudioLanguage(file, root, sourceUrl, spec, lease);
  expect(mocks.correct).not.toHaveBeenCalled();
  expect(await readFile(file, "utf8")).toBe("original bytes");
});

it.each(["probe", "mux"])(
  "retains the downloaded file if the %s needed for tagging fails",
  async (failure) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    if (failure === "probe") mocks.read.mockResolvedValue({ state: "failed", output: "" });
    if (failure === "mux") mocks.correct.mockRejectedValue(new Error("copy failed"));
    try {
      await expect(correctAudioLanguage(file, root, sourceUrl, germanJobSpec, lease)).resolves.toBe(
        undefined
      );
      expect(await readFile(file, "utf8")).toBe("original bytes");
      expect(warning).toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  }
);

it("does not replace the original when the worker is interrupted", async () => {
  mocks.correct.mockImplementation(async (_input: string, output: string) => {
    await writeFile(output, "unfinished copy");
    controller.abort();
  });
  await expect(correctAudioLanguage(file, root, sourceUrl, germanJobSpec, lease)).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("original bytes");
});
