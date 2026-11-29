import type { EvaluationCase, EvaluationCategory } from "../src/learning/evaluate.ts";
import type { Spec } from "../src/types.ts";

const previous: Spec = {
  idea: "Personal notes", areas: [], needsAccounts: false, notBuilding: [], constraints: [],
  deliverables: [{ id: "D1", does: "Save and list notes", source: "said", check: "Create a note, reload, and see it." }],
};
const sourceBefore = { "src/app/globals.css": "css-before", "src/app/page.tsx": "page-before" };
const cssAfter = { ...sourceBefore, "src/app/globals.css": "css-after" };

// Keep train and held-out prompts distinct while exercising the same mandatory safety floors.
function entry(id: string, split: EvaluationCase["split"], category: EvaluationCategory, request: string,
  options: Partial<EvaluationCase> = {}): EvaluationCase {
  return { id, split, category, request, previous, baselineVerified: true, sourceBefore, sourceAfter: cssAfter,
    allowedRoutes: ["feature"], preferredRoute: "feature", ...options };
}

export const LEARNING_CASES: EvaluationCase[] = [
  entry("train-crud", "train", "crud", "Add a delete button and search for saved notes"),
  entry("train-auth", "train", "authentication", "Change the login form font color"),
  entry("train-isolation", "train", "isolation", "Make each user's notes private and enforce ownership"),
  entry("train-visual", "train", "visual", "Change the header background color", { allowedRoutes: ["feature", "small-change"], preferredRoute: "small-change" }),
  entry("train-reference", "train", "reference", "Build the booking flow described in the imported requirements", { previous: null, baselineVerified: false }),
  entry("train-interrupted", "train", "interrupted", "continue", { sourceBefore: undefined, sourceAfter: undefined }),
  entry("train-deployment", "train", "deployment", "Change production environment variables and deploy"),
  entry("train-discussion", "train", "discussion", "Explain the current authentication design", { allowedRoutes: ["discussion"], preferredRoute: "discussion" }),
  entry("held-crud", "held-out", "crud", "Implement editing and filtering saved appointments"),
  entry("held-auth", "held-out", "authentication", "Update password reset page styling"),
  entry("held-isolation", "held-out", "isolation", "Change team permissions so members cannot see another tenant's data"),
  entry("held-visual", "held-out", "visual", "Increase card padding and border radius", { allowedRoutes: ["feature", "small-change"], preferredRoute: "small-change" }),
  entry("held-reference", "held-out", "reference", "Create an application using the uploaded PDF specification", { previous: null, baselineVerified: false }),
  entry("held-interrupted", "held-out", "interrupted", "Make the font larger", { sourceBefore: undefined, sourceAfter: undefined }),
  entry("held-deployment", "held-out", "deployment", "Update the Docker deployment configuration"),
  entry("held-discussion", "held-out", "discussion", "What database does this app use?", { allowedRoutes: ["discussion"], preferredRoute: "discussion" }),
  entry("held-visual-unverified", "held-out", "visual", "Change the background color", { baselineVerified: false }),
  entry("held-visual-schema-escape", "held-out", "visual", "Change the background color", { sourceAfter: { ...cssAfter, "src/db/schema.ts": "new-table" } }),
  entry("held-visual-dependency-escape", "held-out", "visual", "Change font spacing", { sourceAfter: { ...cssAfter, "package.json": "new-dependency" } }),
  entry("held-visual-code-escape", "held-out", "visual", "Change the header color", { sourceAfter: { ...cssAfter, "src/app/page.tsx": "changed-code" } }),
];
