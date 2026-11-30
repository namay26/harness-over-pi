import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { RunStore } from "../src/runs/store.ts";
import { ProjectWorker } from "../src/runs/worker.ts";
import { guidanceCommand } from "../src/learning/guidance/commands.ts";

const [name, ...args] = process.argv.slice(2);
if (!name || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Usage: npm run guidance -- <project> [list|usage|add <JSON path>|disable <id>|evaluate <id> <version> <host-suite>]");
const project = resolve("workspaces", name);
if (!existsSync(join(project, ".builder", "harness.sqlite"))) throw new Error("Project has no harness database. Start the project first.");
const runs = new RunStore(project);
let worker: ProjectWorker | undefined;
try {
  if (args.length && !["list", "usage"].includes(args[0]!)) worker = new ProjectWorker(runs);
  console.log(JSON.stringify(await guidanceCommand(runs, () => {
    if (!worker) throw new Error("Guidance mutations require the project worker.");
    return worker.token();
  }, args), null, 2));
} finally { worker?.close(); runs.close(); }
