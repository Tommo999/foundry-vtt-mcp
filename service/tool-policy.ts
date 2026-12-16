import * as z from "zod";

export type ToolCapability = "common" | "assets" | "local-only";

export const toolRegistry = {
  world_status: { capability: "common", readOnly: true },
  search_records: { capability: "common", readOnly: true },
  read_record: { capability: "common", readOnly: true },
  search_campaign: { capability: "common", readOnly: true },
  view_asset: { capability: "assets", readOnly: true },
  browse_assets: { capability: "assets", readOnly: true },
  search_assets: { capability: "assets", readOnly: true },
  start_asset_upload: { capability: "assets", readOnly: false },
  preview_asset_move: { capability: "assets", readOnly: true },
  move_asset: { capability: "assets", readOnly: false },
  preview_delete: { capability: "common", readOnly: true },
  preview_undo: { capability: "common", readOnly: true },
  request_status: { capability: "common", readOnly: true },
  run_macro: { capability: "local-only", readOnly: false },
  create_record: { capability: "common", readOnly: false },
  patch_record: { capability: "common", readOnly: false },
  delete_record: { capability: "common", readOnly: false },
  reorder_journal_pages: { capability: "common", readOnly: false },
  assign_spell: { capability: "common", readOnly: false },
  prepare_spell: { capability: "common", readOnly: false },
  write_batch: { capability: "common", readOnly: false },
  undo_change_set: { capability: "common", readOnly: false }
} as const satisfies Record<string, { capability: ToolCapability; readOnly: boolean }>;

export type ToolName = keyof typeof toolRegistry;

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(toolRegistry, name);
}

export const toolPolicyVariable = "MCP_TOOL_POLICY";

export class ToolPolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolPolicyConfigError";
  }
}

const toolNameSchema = z.enum(Object.keys(toolRegistry) as [ToolName, ...ToolName[]]);
const identityKey = z.string().min(1).refine(value => value.trim() === value, "Identity values must not have surrounding whitespace.");
const toolListSchema = z.array(toolNameSchema).superRefine((tools, context) => {
  if (new Set(tools).size !== tools.length) context.addIssue({ code: "custom", message: "Duplicate tool name." });
});
const ruleSchema = z.union([
  z.strictObject({ worldId: identityKey, userId: identityKey, preset: z.literal("read-only") }),
  z.strictObject({ worldId: identityKey, userId: identityKey, tools: toolListSchema })
]);
const configSchema = z.strictObject({ identities: z.array(ruleSchema) }).superRefine((config, context) => {
  const seen = new Set<string>();
  config.identities.forEach((rule, index) => {
    const key = subjectKey(rule.worldId, rule.userId);
    if (seen.has(key)) context.addIssue({ code: "custom", message: `Duplicate identity rule at identities[${index}].`, path: ["identities", index] });
    seen.add(key);
  });
});

export type ToolPolicyRule = { readonly preset: "read-only" } | { readonly tools: ReadonlySet<ToolName> };
export type ToolPolicy =
  | { readonly kind: "unrestricted" }
  | { readonly kind: "deny-all"; readonly reason: string }
  | { readonly kind: "configured"; readonly rules: ReadonlyMap<string, ToolPolicyRule> };

function subjectKey(worldId: string, userId: string) {
  return JSON.stringify([worldId, userId]);
}

export function parseToolPolicy(raw: string): ToolPolicy {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ToolPolicyConfigError("The value is not valid JSON."); }
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) throw new ToolPolicyConfigError("The configuration does not match the documented format.");
  const rules = new Map<string, ToolPolicyRule>();
  for (const rule of parsed.data.identities) {
    rules.set(subjectKey(rule.worldId, rule.userId), "preset" in rule ? { preset: "read-only" } : { tools: new Set(rule.tools) });
  }
  return { kind: "configured", rules };
}

export function loadToolPolicy(env: Record<string, string | undefined> = process.env,
  report: (message: string) => void = message => console.error(message)): ToolPolicy {
  const raw = env[toolPolicyVariable];
  if (raw === undefined || raw.trim() === "") return { kind: "unrestricted" };
  try { return parseToolPolicy(raw); }
  catch (error) {
    const reason = error instanceof ToolPolicyConfigError ? error.message : "The value is not valid JSON.";
    report(`${toolPolicyVariable} is invalid, so all MCP tools are disabled. ${reason}`);
    return { kind: "deny-all", reason };
  }
}

export function toolAllowedByPolicy(policy: ToolPolicy, identity: { worldId: string; userId: string }, name: ToolName): boolean {
  if (policy.kind === "unrestricted") return true;
  if (policy.kind === "deny-all") return false;
  const rule = policy.rules.get(subjectKey(identity.worldId, identity.userId));
  if (!rule) return true;
  return "preset" in rule ? toolRegistry[name].readOnly : rule.tools.has(name);
}
