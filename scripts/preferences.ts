import { resolve } from "node:path";
import { preferenceCommand } from "../src/memory/commands.ts";

const [project, ...args] = process.argv.slice(2);
if (!project || !/^[a-zA-Z0-9_-]+$/.test(project)) throw new Error("Usage: npm run preferences -- <project> [list|forget <id>|clear]");
console.log(JSON.stringify(preferenceCommand(resolve("workspaces", project), args), null, 2));
