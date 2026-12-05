import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--emit-dmmf")) {
  // Official Prisma generator JSON-RPC protocol: persists the compiler-produced
  // datamodel DMMF next to the generated client so runtime catalog checks and
  // dual-backend parity tests stay unweakened under Prisma 7 without bundling
  // Prisma CLI internals into production images.
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    try {
      if (req.method === "getManifest") {
        process.stderr.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              manifest: {
                prettyName: "Pingufunk DMMF Snapshot",
                defaultOutput: "",
              },
            },
          })}\n`
        );
      } else if (req.method === "generate") {
        const output = req.params?.generator?.output?.value;
        if (!output) throw new Error("Missing DMMF output path");
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(
          output,
          `${JSON.stringify({ datamodel: req.params.dmmf.datamodel }, null, 2)}\n`
        );
        process.stderr.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: null })}\n`);
      }
    } catch (error) {
      process.stderr.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        })}\n`
      );
    }
  });
} else {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const configs = ["prisma.config.ts", "prisma/legacy/sqlite/prisma.config.ts"];

  for (const config of configs) {
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, "node_modules/prisma/build/index.js"),
        "generate",
        "--config",
        resolve(root, config),
      ],
      { cwd: root, encoding: "utf8", timeout: 120_000 }
    );
    if (result.error || result.status !== 0) {
      console.error("Database client generation failed");
      process.exit(1);
    }
  }

  // Scope generated/*.ts as ESM so Node 26 native TypeScript stripping loads
  // generated clients directly without MODULE_TYPELESS_PACKAGE_JSON reparsing.
  mkdirSync(resolve(root, "generated"), { recursive: true });
  writeFileSync(resolve(root, "generated/package.json"), '{\n  "type": "module"\n}\n');
  console.log("SQLite and PostgreSQL clients generated");
}
