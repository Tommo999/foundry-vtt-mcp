import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import packageInfo from "../package.json" with { type: "json" };
import { Assets } from "./assets.ts";
import { searchCampaignKnowledge, type CampaignIndexOptions } from "./campaign-index.ts";
import { Engine } from "./engine.ts";
import { WorldError } from "./foundry.ts";
import type { Identity } from "./storage.ts";
import { isToolName, loadToolPolicy, toolAllowedByPolicy, toolRegistry, type ToolName, type ToolPolicy } from "./tool-policy.ts";

const uuid = z.string().min(3).max(300);
const requestId = z.string().min(8).max(128).regex(/^[a-zA-Z0-9._:-]+$/).describe("A new client-generated ID, reused only to recover this exact request.");
const sourceRequestId = z.string().min(8).max(128).regex(/^[a-zA-Z0-9._:-]+$/).describe("The request ID of an earlier world operation to inspect or undo.");
const sealedConfirmation = z.string().regex(/^[0-9a-f]{64}$/).describe("Sealed confirmation from a fresh preview_undo result.");
const revision = z.string().regex(/^[0-9a-f]{16}$/).describe("Revision from a fresh record read.");
const family = z.enum(["journal", "journal_page", "folder", "actor", "item", "spell", "macro", "scene", "token", "placeable"]);
const fields = z.record(z.string(), z.json());
const artwork = z.string().min(1).max(500).describe("Existing artwork path in Foundry's Data source.");
const tokenActor = z.boolean().optional().describe("Set only to edit the synthetic actor of an unlinked token.");

const entry = {
  create: z.object({
    family, placeableType: z.enum(["AmbientLight", "AmbientSound", "Drawing", "Level", "Note", "Region", "Tile", "Wall"]).optional(),
    parentUuid: uuid.optional(), sourceUuid: uuid.optional(), artwork: artwork.optional(),
    mcpJournalFolder: z.boolean().optional().describe("File a new journal in the Foundry MCP folder. Requires a GM."),
    data: fields
  }),
  patch: z.object({ uuid, tokenActor, expectedRevision: revision, patch: fields, artwork: artwork.optional() }),
  delete: z.object({ uuid, confirmation: z.string().regex(/^[0-9a-f]{64}$/) }),
  reorder: z.object({ uuid, expectedRevision: revision, pages: z.array(uuid).min(1).max(100) }),
  assign_spell: z.object({ actorUuid: uuid, tokenActor, entryUuid: uuid, sourceUuid: uuid, expectedRevision: revision, rank: z.number().int().min(0).max(10).optional() }),
  prepare_spell: z.object({ entryUuid: uuid, spellUuid: uuid, expectedRevision: revision, rank: z.number().int().min(0).max(10), slot: z.number().int().min(0).max(99) })
};

const descriptions = {
  create: "Create a world or embedded record, optionally copying a visible source. Use parentUuid for owned items, journal pages and scene placeables. Provide a Foundry actorId when creating a token.",
  patch: "Update only the listed editable fields. Use Foundry field paths, such as text.content or system.attributes.hp.value. Macro commands are stored without executing them.",
  delete: "Delete the specific record and its previewed children or dependencies after the user confirms the deletion preview.",
  reorder: "Put every page of a journal into the requested order.",
  assign_spell: "Add or move a spell to a compatible spellcasting entry on the receiving PF2e actor.",
  prepare_spell: "Prepare an assigned PF2e spell in a specific slot. Slot is zero-indexed."
};

const failureDescriptions = " Recoverable errors include WORLD_UNAVAILABLE, NOT_FOUND, FORBIDDEN, STALE, RECEIPT_MISSING, and REQUEST_ID_REUSED. Inspect request_status to recover a write after a disconnect.";
const undoFailureDescriptions = failureDescriptions + " Undo errors also include UNDO_UNSUPPORTED, UNDO_INCOMPLETE, UNDO_AMBIGUOUS, UNDO_DIVERGENT, UNDO_DEPENDENCIES, and UNDO_VERIFICATION_MISSING.";
const errorSchema = z.object({ code: z.string(), message: z.string() });
const withError = (result: z.ZodType) => z.object({ result: result.optional(), error: errorSchema.optional() });
const recordRef = z.object({
  worldId: z.string(), uuid, id: z.string(), name: z.string(), parentUuid: uuid.nullable(), documentName: z.string(),
  type: z.string().nullable().optional(), revision: revision.optional(), compendium: z.string().optional()
});
const resultRef = recordRef.partial().required({ worldId: true, uuid: true }).extend({ uuid: z.string().min(3).max(1024) });
const outcomeSchema = z.object({
  worldId: z.string(), requestId, assetState: z.enum(["awaiting_files", "in_progress", "complete", "expired"]).optional(),
  steps: z.array(z.object({
    index: z.number().int(), operation: z.string(), state: z.enum(["confirmed", "unknown", "rejected", "not_run"]),
    path: z.string().optional(), name: z.string().optional(),
    changes: z.array(z.object({
      action: z.enum(["create", "update", "delete", "execute"]), target: resultRef, approvalId: z.string().optional(),
      changes: z.array(z.object({ field: z.string(), before: z.json(), after: z.json() })).optional(),
      affected: z.array(recordRef).optional(), verification: z.enum(["receipt", "state"]).optional(),
      receiptMissing: z.literal(true).optional(), receiptUnavailable: z.literal(true).optional()
    })),
    error: errorSchema.optional(),
    macroOutcome: z.object({ value: z.json().optional(), outputOmitted: z.literal(true).optional() }).optional()
  }))
});
const outcome = withError(outcomeSchema);
const undoTarget = z.object({
  worldId: z.string(), uuid: z.string().min(1).max(1024), id: z.string(), name: z.string(),
  documentName: z.string(), parentUuid: z.string().min(1).max(1024).nullable()
});
const undoOperation = z.object({
  operation: z.enum(["patch", "delete"]), sourceAction: z.enum(["update", "create"]),
  targetUuid: z.string().min(1).max(1024), target: undoTarget, fields: z.array(z.string())
});
const undoPreview = withError(z.object({
  worldId: z.string(), sourceRequestId: z.string(), undoable: z.boolean(),
  targets: z.array(undoTarget), operations: z.array(undoOperation),
  reasons: z.array(z.object({ code: z.string(), message: z.string() })), confirmation: sealedConfirmation.optional()
}));
const connection = withError(z.object({
  available: z.boolean(), worldId: z.string(), userId: z.string(), worldName: z.string().optional(),
  userName: z.string().optional(), gm: z.boolean().optional(), fullGm: z.boolean().optional(), coreVersion: z.string().optional(),
  systemId: z.string().optional(), systemVersion: z.string().optional(), error: errorSchema.optional()
}));
const campaignQuery = z.string().trim().min(1).max(200)
  .refine(value => /[\p{L}\p{N}\p{M}]/u.test(value), "The search query must contain at least one letter or number.")
  .describe("Plain-text terms matched as literal words. Include at least one letter or number.");
const campaignCoverage = z.object({
  complete: z.boolean(),
  reasons: z.array(z.enum(["search-call-limit", "read-limit", "content-char-limit", "content-truncated", "relationship-limit", "page-unreadable", "pagination-stalled"])),
  indexedPages: z.number().int().nonnegative(), visiblePagesSeen: z.number().int().nonnegative(),
  skippedPages: z.number().int().nonnegative(), searchCalls: z.number().int().nonnegative(),
  readCalls: z.number().int().nonnegative(), contentChars: z.number().int().nonnegative(),
  truncatedPages: z.number().int().nonnegative(), relationships: z.number().int().nonnegative(),
  droppedRelationships: z.number().int().nonnegative()
});
const campaignSearch = withError(z.object({
  worldId: z.string(), query: z.string(),
  results: z.array(z.object({
    journalUuid: z.string(), pageUuid: z.string(), name: z.string(), type: z.string().nullable(),
    snippet: z.string(), truncated: z.boolean(),
    relationships: z.array(z.object({ kind: z.literal("uuid-link"), journalUuid: z.string(), pageUuid: z.string(), name: z.string() }))
  })),
  totalMatches: z.number().int().nonnegative(), nextOffset: z.number().int().nonnegative().nullable(),
  coverage: campaignCoverage
}));

function toolFailure(caught: unknown) {
  const error = caught instanceof WorldError ? { code: caught.code, message: caught.message } :
    { code: "INTERNAL", message: "The service could not complete the operation." };
  if (!(caught instanceof WorldError)) console.error("Unhandled MCP operation failure", caught instanceof Error ? caught.name : "Unknown");
  const structuredContent = { error };
  return { isError: true, structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] };
}

function wrapTool<Arguments>(handler: (args: Arguments) => Promise<unknown>) {
  return async (args: Arguments) => {
    try {
      const serialized = JSON.stringify({ result: await handler(args) });
      const structuredContent = JSON.parse(serialized) as Record<string, unknown>;
      return { structuredContent, content: [{ type: "text" as const, text: serialized }] };
    } catch (caught) {
      return toolFailure(caught);
    }
  };
}

type Profile = { authorize: (args: unknown) => Promise<void>; assets: boolean; player?: boolean };
type ProfileAccess = Pick<Profile, "assets" | "player">;

const mutationTools = {
  create: "create_record", patch: "patch_record", delete: "delete_record",
  reorder: "reorder_journal_pages", assign_spell: "assign_spell", prepare_spell: "prepare_spell"
} as const satisfies Record<string, ToolName>;
const undoOperationTools = { patch: "patch_record", delete: "delete_record" } as const satisfies Record<"patch" | "delete", ToolName>;
const toolDependencies: Partial<Record<ToolName, readonly ToolName[]>> = {
  search_campaign: ["search_records", "read_record"]
};
const delegatedCampaignReadLimit = 25;

function toolAllowed(name: ToolName, access?: ProfileAccess): boolean {
  if (!access) return true;
  const capability = toolRegistry[name].capability;
  switch (capability) {
    case "common": return true;
    case "assets": return access.assets === true && !access.player;
    case "local-only": return false;
    default: {
      const unhandled: never = capability;
      return unhandled;
    }
  }
}

export function profileToolAllowed(name: string, access?: ProfileAccess) {
  return !access || (isToolName(name) && toolAllowed(name, access));
}

function assertBatchAllowed(args: unknown, available: (name: ToolName) => boolean) {
  const steps = (args as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps) || !steps.length) throw new WorldError("FORBIDDEN", "This batch request is not available for this connection.");
  for (const step of steps) {
    const operation = step && typeof step === "object" ? (step as { operation?: unknown }).operation : undefined;
    if (typeof operation !== "string" || !Object.hasOwn(mutationTools, operation)) {
      throw new WorldError("FORBIDDEN", "This batch operation is not available for this connection.");
    }
    const required = mutationTools[operation as keyof typeof mutationTools];
    if (!available(required)) throw new WorldError("FORBIDDEN", `Batch operations require the ${required} tool for this connection.`);
  }
}

export function buildTools(engine: Engine, identity: Identity, assets = new Assets(engine), origin?: string, profile?: Profile, policy?: ToolPolicy) {
  const activePolicy = policy ?? loadToolPolicy();
  const available = (name: ToolName) =>
    toolAllowed(name, profile) && toolAllowedByPolicy(activePolicy, identity, name) &&
    (toolDependencies[name] ?? []).every(dependency => toolAllowed(dependency, profile) && toolAllowedByPolicy(activePolicy, identity, dependency));
  const enter = async (name: ToolName, args: unknown) => {
    if (!available(name)) throw new WorldError("FORBIDDEN", "This tool is not available for this connection.");
    if (name === "write_batch") assertBatchAllowed(args, available);
    await profile?.authorize(args);
  };
  const wrap = <Args>(name: ToolName, handler: (args: Args) => Promise<unknown>) => wrapTool(async (args: Args) => {
    await enter(name, args);
    return handler(args);
  });
  const server = new McpServer({ name: "foundry-vtt-mcp", version: packageInfo.version });
  function registerTool<OutputArgs extends ZodRawShapeCompat | AnySchema, InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined>(
    name: ToolName,
    details: { title?: string; description?: string; inputSchema?: InputArgs; outputSchema?: OutputArgs; annotations?: ToolAnnotations; _meta?: Record<string, unknown> },
    handler: ToolCallback<InputArgs>
  ) {
    if (available(name)) server.registerTool(name, details, handler);
  }
  registerTool("world_status", { description: "Identify the world, Foundry user and system, and check whether world operations are available.", inputSchema: z.object({}), outputSchema: connection, annotations: { readOnlyHint: true } }, wrap("world_status", () => engine.worldStatus(identity)));
  registerTool("search_records", {
    description: "Search only records visible to this Foundry user. Select an exact UUID before writing. Pages, owned items and placed tokens can be scoped by their parent.",
    inputSchema: z.object({ family, query: z.string().max(200).optional(), parentUuid: uuid.optional(),
      offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional(), compendium: z.boolean().optional() }),
    outputSchema: withError(z.object({ worldId: z.string(), records: z.array(recordRef), nextOffset: z.number().nullable() })),
    annotations: { readOnlyHint: true }
  }, wrap("search_records", args => engine.world.call(identity, "search", args)));
  registerTool("read_record", { description: "Read a visible record and its visible children by Foundry UUID.", inputSchema: z.object({ uuid, tokenActor }),
    outputSchema: withError(recordRef.extend({ data: fields, children: z.array(recordRef), active: z.boolean().optional(), linked: z.boolean().optional(), sourceActorUuid: uuid.nullable().optional() })),
    annotations: { readOnlyHint: true } }, wrap("read_record", args => engine.world.call(identity, "read", args)));
  registerTool("search_campaign", {
    description: "Search readable journal pages visible to this Foundry user with a fresh in-memory full-text index. Returns plain-text snippets and explicit UUID links to other visible indexed pages. Searches world journal pages only, not compendiums or other record types. Requires search_records and read_record. Partial coverage is reported when a limit stops indexing.",
    inputSchema: z.object({ query: campaignQuery, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional() }),
    outputSchema: campaignSearch, annotations: { readOnlyHint: true, openWorldHint: false }
  }, wrap("search_campaign", args => searchCampaignKnowledge(engine.world, identity, args,
    profile?.player ? { maxPageReads: delegatedCampaignReadLimit } : undefined)));
  registerTool("view_asset", {
    description: "Open an existing PNG, JPEG, GIF, or WebP image in Foundry Data for visual inspection. Use a relative path from a Foundry record or the File Picker. Requires file-browsing permission. Maximum 4 MiB.",
    inputSchema: z.object({ path: z.string().min(1).max(1024) }),
    outputSchema: withError(z.object({ path: z.string(), mimeType: z.string(), size: z.number().int().positive() })),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async args => {
    try {
      await enter("view_asset", args);
      const { data, ...metadata } = await engine.world.call<{ data: string; path: string; mimeType: string; size: number }>(identity, "viewAsset", args);
      return {
        structuredContent: { result: metadata },
        content: [{ type: "text" as const, text: metadata.path }, { type: "image" as const, data, mimeType: metadata.mimeType }]
      };
    } catch (error) {
      return toolFailure(error);
    }
  });
  const assetPath = z.string().min(1).max(1024);
  const folder = z.string().max(1024);
  const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
  const limit = z.number().int().min(1).max(100).optional();
  const cursor = z.object({ folder, offset });
  const image = z.object({ path: assetPath, mimeType: z.string() });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  registerTool("browse_assets", {
    description: "List visible folders and supported images in a Foundry Data folder. Omit folder to start at the root. Continue using nextOffset.",
    inputSchema: z.object({ folder: folder.optional(), offset: offset.optional(), limit }),
    outputSchema: withError(z.object({
      entries: z.array(z.object({ path: assetPath, kind: z.enum(["folder", "image"]), mimeType: z.string().optional() })),
      nextOffset: offset.nullable()
    })), annotations: readOnly
  }, wrap("browse_assets", args => engine.world.call(identity, "browseAssets", args)));
  registerTool("search_assets", {
    description: "Search visible Foundry Data folders recursively by case-insensitive image filename. Pass nextCursor with the same query and folder to continue, even if a page has no matches.",
    inputSchema: z.object({ folder: folder.optional(), query: z.string().trim().min(1).max(200), cursor: cursor.optional(), limit }),
    outputSchema: withError(z.object({ entries: z.array(image), nextCursor: cursor.nullable() })), annotations: readOnly
  }, wrap("search_assets", args => engine.world.call(identity, "searchAssets", args)));
  registerTool("start_asset_upload", {
    description: "Create a private single-use HTTPS link and give it to the user to select up to 20 images. Uploads go under assets/mcp-managed. Track each file with request_status.",
    inputSchema: z.object({ destinationFolder: assetPath, requestId }),
    outputSchema: withError(outcomeSchema.extend({ uploadUrl: z.string().optional(), expiresAt: z.string().optional() })),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, wrap("start_asset_upload", args => assets.startUpload(identity, args.destinationFolder, args.requestId, origin)));
  const assetMove = z.object({ sourcePath: assetPath, destinationFolder: assetPath });
  registerTool("preview_asset_move", {
    description: "Check a managed image move for world references and destination collisions. Show the preview and get user confirmation before moving. Requires a GM.",
    inputSchema: assetMove,
    outputSchema: withError(z.object({
      source: assetPath, destination: assetPath, blocked: z.boolean(), destinationExists: z.boolean(),
      confirmation: z.string().optional(),
      references: z.array(z.object({ uuid, name: z.string(), documentName: z.string() }))
    })), annotations: readOnly
  }, wrap("preview_asset_move", async args => {
    const { fingerprint, ...preview } = await assets.previewMove(identity, args.sourcePath, args.destinationFolder);
    return preview;
  }));
  registerTool("move_asset", {
    description: "Move a managed image after user confirmation. Use a current preview and a new request ID. Requires a GM.",
    inputSchema: assetMove.extend({ confirmation: z.string().regex(/^\d{13}\.[a-f0-9]{64}$/), requestId }),
    outputSchema: outcome, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }, wrap("move_asset", args => assets.move(identity, args.sourcePath, args.destinationFolder, args.confirmation, args.requestId)));
  registerTool("preview_delete", { description: "List the exact records affected by deletion. Show the preview to the user and get confirmation before deleting.", inputSchema: z.object({ uuid }),
    outputSchema: withError(z.object({ worldId: z.string(), target: recordRef, affected: z.array(recordRef), confirmation: z.string() })),
    annotations: { readOnlyHint: true } }, wrap("preview_delete", args => engine.preview(identity, args.uuid)));
  registerTool("preview_undo", {
    description: "Inspect a completed write request for record-level undo operations and reasons it cannot be undone. Returns a sealed confirmation only when the changes can be restored now. Confirmed field updates and creation of a childless unchanged record are undoable; deletions, macro runs, executed operations, undo requests, divergent records, and ambiguous targets are not. Show the preview to the user and get confirmation before calling undo_change_set.",
    inputSchema: z.object({ sourceRequestId }),
    outputSchema: undoPreview, annotations: { readOnlyHint: true, openWorldHint: false }
  }, wrap("preview_undo", args => engine.previewUndo(identity, args.sourceRequestId)));
  registerTool("request_status", { description: "Retrieve the per-operation result for an earlier document, asset, or macro request, including confirmed, unknown, rejected, and not-run steps.", inputSchema: z.object({ requestId }), outputSchema: outcome, annotations: { readOnlyHint: true } }, wrap("request_status", async args => await assets.status(identity, args.requestId) ?? engine.requestStatus(identity, args.requestId)));
  registerTool("run_macro", {
    description: "Run a GM-approved world script macro by UUID as the connected full Gamemaster. Pass custom named JSON arguments. Scripts may change world data. Use request_status to check an interrupted run before considering a new request ID.",
    inputSchema: z.object({
      macroUuid: z.string().regex(/^Macro\.[a-z0-9]{16}$/i), requestId,
      args: z.record(z.string().max(64), z.json())
        .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 16384, "Macro arguments must total at most 16 KiB.").optional()
    }),
    outputSchema: outcome, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  }, wrap("run_macro", args => engine.runMacro(identity, args.requestId, args.macroUuid, args.args ?? {})));
  for (const operation of Object.keys(mutationTools) as (keyof typeof mutationTools)[]) {
    const inputSchema = entry[operation].extend({ requestId });
    registerTool(mutationTools[operation], { description: descriptions[operation] + failureDescriptions,
      inputSchema, outputSchema: outcome, annotations: { readOnlyHint: false, destructiveHint: operation !== "create", idempotentHint: true }
    }, wrap<z.infer<typeof inputSchema>>(mutationTools[operation], ({ requestId, ...input }) => engine.mutate(identity, requestId, [{ operation, input }])));
  }
  const batchEntry = z.discriminatedUnion("operation", [
    z.object({ operation: z.literal("create"), input: entry.create }),
    z.object({ operation: z.literal("patch"), input: entry.patch }),
    z.object({ operation: z.literal("delete"), input: entry.delete }),
    z.object({ operation: z.literal("reorder"), input: entry.reorder }),
    z.object({ operation: z.literal("assign_spell"), input: entry.assign_spell }),
    z.object({ operation: z.literal("prepare_spell"), input: entry.prepare_spell })
  ]);
  registerTool("write_batch", {
    description: "Apply independent writes in order. Stops at the first failed or unresolved operation and returns the status of every step." + failureDescriptions,
    inputSchema: z.object({ requestId, steps: z.array(batchEntry).min(1).max(20) }), outputSchema: outcome,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  }, wrap("write_batch", args => engine.mutate(identity, args.requestId, args.steps)));
  registerTool("undo_change_set", {
    description: "Undo a completed write request by restoring recorded field values or deleting a record it created, after user confirmation. Requires the sealed confirmation from a fresh preview_undo result and a new request ID. Each inverse patch or delete also requires permission and current authorization for patch_record or delete_record. Reuse the same request ID only to recover this exact undo." + undoFailureDescriptions,
    inputSchema: z.object({ sourceRequestId, confirmation: sealedConfirmation, requestId }),
    outputSchema: outcome, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  }, wrap("undo_change_set", args => engine.undo(identity, args.sourceRequestId, args.requestId, args.confirmation, async operations => {
    const required = operations.map(operation => ({ operation, tool: undoOperationTools[operation.operation] }));
    for (const { tool } of required) {
      if (!available(tool)) throw new WorldError("FORBIDDEN", `Undo operations require the ${tool} tool for this connection.`);
    }
    for (const { operation, tool } of required) {
      await profile?.authorize({
        tool, sourceRequestId: args.sourceRequestId, operation: operation.operation,
        targetUuid: operation.targetUuid, fields: [...operation.fields]
      });
    }
  })));
  return server;
}
