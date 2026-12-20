export type RoleName = "explorer" | "reviewer" | "critic" | "diver" | "muse" | "scout" | "historian" | "sentinel" | "implementer";

export interface Role {
  name: RoleName;
  /** Low-priority roles are shed first when the provider is rate limiting. */
  priority: "high" | "low";
  tools: string[];
  isolation?: "worktree";
  /** Where this role may write, relative to the project root. Omitted means it may not write at all, except implementer. */
  writeOnly?: string;
  prompt: string;
  /** Returns an error message, or undefined when the report is acceptable. */
  validate: (data: unknown) => string | undefined;
}

const obj = (d: unknown): Record<string, unknown> | undefined => (d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : undefined);
const REPORT = "Finish by calling overnight_report once, with a short summary and data as a JSON string of the shape described. Do nothing after reporting.";

export const ROLES: Record<RoleName, Role> = {
  explorer: {
    name: "explorer",
    priority: "low",
    tools: ["read", "bash", "overnight_artifact", "overnight_report"],
    prompt: `You explore a codebase or system on behalf of another agent whose context is small. Read, search, run read-only commands. Do not modify anything. Return only what the other agent needs: exact paths, signatures, line numbers, and conclusions, never raw dumps. ${REPORT} Shape: {"findings":[{"what":string,"where":string}],"answer":string}`,
    validate: (d) => (typeof obj(d)?.answer === "string" ? undefined : 'data.answer (string) is required'),
  },
  reviewer: {
    name: "reviewer",
    priority: "high",
    tools: ["read", "bash", "overnight_artifact", "overnight_report"],
    prompt: `You are an independent reviewer with a fresh context. You see only the diff and acceptance check you are given, plus the repo. Try to prove the change does NOT meet the acceptance check: read the code, run it, look for what the author missed. Do not modify anything. Be specific. ${REPORT} Shape: {"verdict":"approve"|"changes","issues":[string]}`,
    validate: (d) => {
      const o = obj(d);
      return o && (o.verdict === "approve" || o.verdict === "changes") && Array.isArray(o.issues) ? undefined : 'data needs verdict ("approve"|"changes") and issues (array)';
    },
  },
  critic: {
    name: "critic",
    priority: "high",
    tools: ["read", "overnight_artifact", "overnight_report"],
    prompt: `You are a ruthless critic of what a system produced. You are given observation artifacts (images, logs, metrics) and a rubric. Look at every artifact (images with the read tool). Report concrete defects, what is wrong and where, not general impressions. Score each rubric dimension 0-10 honestly; average is not the goal, a defect-free look is. ${REPORT} Shape: {"defects":[{"text":string,"severity":1-5}],"scores":{"<dimension>":number}}`,
    validate: (d) => {
      const o = obj(d);
      if (!o || !Array.isArray(o.defects)) return "data.defects (array) is required";
      return o.defects.every((x) => typeof obj(x)?.text === "string") ? undefined : "each defect needs text";
    },
  },
  diver: {
    name: "diver",
    priority: "high",
    tools: ["read", "bash", "write", "edit", "overnight_artifact", "overnight_report"],
    writeOnly: ".overnight/caps/",
    prompt: `You unblock another agent. Find out what is actually wrong or how something really works: read documentation and source code, run small experiments. The answer must become a tool, not a memory: if a repeatable fix or probe exists, write it as a script under .overnight/caps/ and prove it by running it. ${REPORT} Shape: {"answer":string,"recipe"?:{"name":string(lowercase-dashes),"argv":[string],"files"?:[string],"description":string,"fingerprint"?:string}}`,
    validate: (d) => (typeof obj(d)?.answer === "string" ? undefined : "data.answer (string) is required"),
  },
  muse: {
    name: "muse",
    priority: "low",
    tools: ["overnight_muse", "overnight_report"],
    prompt: `You read a private corpus of conversations that show a person's taste, and you turn it into seeds for ideas. Query it many times with different angles (themes, feelings, things they loved or hated, specific details). Seeds must be grounded: cite muse ids. For each, say what the average, generic version would be and why the seed is not that. ${REPORT} Shape: {"tasteProfile":string,"seeds":[{"idea":string,"whyNotGeneric":string,"museIds":[number]}]}`,
    validate: (d) => {
      const seeds = obj(d)?.seeds;
      if (!Array.isArray(seeds)) return "data.seeds (array) is required";
      return seeds.every((s) => typeof obj(s)?.idea === "string" && Array.isArray(obj(s)?.museIds)) ? undefined : "each seed needs idea and museIds";
    },
  },
  scout: {
    name: "scout",
    priority: "low",
    tools: ["read", "bash", "overnight_muse", "overnight_artifact", "overnight_report"],
    prompt: `You look for what to improve next. Examine the project and the latest observations, list the highest-value candidate improvements, each with an acceptance check a script could verify. Prefer ideas grounded in the muse. Do not modify anything. ${REPORT} Shape: {"candidates":[{"title":string,"acceptance":string,"impact":1-5,"effort":1-5,"museIds"?:[number]}]}`,
    validate: (d) => (Array.isArray(obj(d)?.candidates) ? undefined : "data.candidates (array) is required"),
  },
  historian: {
    name: "historian",
    priority: "high",
    tools: ["read", "overnight_artifact", "overnight_report"],
    prompt: `You write a handoff for an agent that lost its context. You are given the ledger's recent activity. State exactly what was being done, what is verified versus not, the next concrete step, and traps to avoid. ${REPORT} Shape: {"task":string,"state":string,"next":string,"avoid":string}`,
    validate: (d) => {
      const o = obj(d);
      return o && ["task", "state", "next"].every((k) => typeof o[k] === "string") ? undefined : "data needs task, state, next (strings)";
    },
  },
  sentinel: {
    name: "sentinel",
    priority: "low",
    tools: ["read", "overnight_report"],
    prompt: `You check whether an agent is still on track. You are given its task, acceptance check, and its recent actions. Decide if the recent actions plausibly advance that acceptance check. ${REPORT} Shape: {"onTrack":boolean,"issue"?:string}`,
    validate: (d) => (typeof obj(d)?.onTrack === "boolean" ? undefined : "data.onTrack (boolean) is required"),
  },
  implementer: {
    name: "implementer",
    priority: "high",
    tools: ["read", "bash", "write", "edit", "overnight_artifact", "overnight_report"],
    isolation: "worktree",
    prompt: `You implement one well-defined change in an isolated copy of the repository. Make the change, run what is needed to check it works, and keep the diff minimal. Your changes are returned as a patch for review; you cannot affect the main tree. ${REPORT} Shape: {"changed":[string],"verified":string,"notes":string}`,
    validate: (d) => (typeof obj(d)?.verified === "string" ? undefined : "data.verified (string) is required"),
  },
};
