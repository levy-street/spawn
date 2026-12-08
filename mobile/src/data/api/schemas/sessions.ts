import { z } from "zod";
import { IsoDateTimeSchema, UUIDSchema } from "@/data/api/schemas/common";

export const TilePlacementSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int(),
  h: z.number().int(),
});
export const SessionCreateSchema = z.object({
  host_id: UUIDSchema,
  cwd: z.string(),
  name: z.string().max(128).nullable().optional(),
  /** The agent this window is being opened as: the type a duplicate copies. */
  agent_id: UUIDSchema.nullable().optional(),
  /** The conversation that agent is being started with, for a restart to
   *  resume. Only meaningful with `agent_id`. */
  agent_session_id: z.string().max(64).nullable().optional(),
  skill_ids: z.array(UUIDSchema).nullable().optional(),
  workspace_id: UUIDSchema.nullable().optional(),
  tile: TilePlacementSchema.nullable().optional(),
});
export const SessionPatchSchema = z.object({
  name: z.string().nullable().optional(),
  /** Sent when an agent is launched into a running window, and sent as null
   *  when it is stopped back to a bare prompt. Omitted leaves the type be. */
  agent_id: UUIDSchema.nullable().optional(),
  /** Travels with `agent_id`: a fresh conversation for a fresh launch, null
   *  for a stop. */
  agent_session_id: z.string().max(64).nullable().optional(),
  /** The owner's own mark on the window; null clears it. "fine" also marks
   *  the window seen. */
  flag: z.enum(["fine", "attention", "urgent"]).nullable().optional(),
});
/**
 * Run the same window on another host: the row — id, name, agent, skills —
 * stays, and a fresh login shell replaces the old one in `cwd` there.
 * `expected_host_id` is where this client saw the window; one moved meanwhile
 * from another device is refused (`move_conflict`) rather than moved twice.
 */
export const SessionMoveSchema = z.object({
  host_id: UUIDSchema,
  cwd: z.string().min(1).max(1024),
  expected_host_id: UUIDSchema,
  /** The agent this device starts in it over there, which types a window
   *  nothing recorded as one — a shell someone typed `claude` into. Omitted
   *  leaves the type be. */
  agent_id: UUIDSchema.nullable().optional(),
  /** The new conversation the agent starts with over there, or none. */
  agent_session_id: z.string().max(64).nullable().optional(),
});
export const SessionOutSchema = z.object({
  id: UUIDSchema,
  name: z.string().nullable(),
  host_id: UUIDSchema,
  host_name: z.string().nullable(),
  cwd: z.string(),
  status: z.string(),
  started_at: IsoDateTimeSchema,
  exited_at: IsoDateTimeSchema.nullable(),
  exit_code: z.number().int().nullable(),
  last_output_at: IsoDateTimeSchema.nullable(),
  last_input_at: IsoDateTimeSchema.nullable(),
  last_activity_at: IsoDateTimeSchema.nullable(),
  activity_state: z.string(),
  activity_label: z.string(),
  foreground_command: z.string().nullable(),
  /**
   * What this window was opened as, as opposed to `foreground_command`, which
   * is whatever holds the terminal this second. Defaulted rather than required
   * so a bundle that reaches a phone before its server does still parses.
   */
  agent_id: UUIDSchema.nullable().default(null),
  /**
   * The conversation that agent was started with — what SPAWN D typed after
   * `--session-id` — so a restart can `--resume` it. Null for a window whose
   * agent was started by hand, or before this was recorded.
   */
  agent_session_id: z.string().nullable().default(null),
  /**
   * When the owner last had this window in front of them, on any device, by
   * the server's clock. A window that went quiet or stopped after this wants
   * attention; one that did so before has already been seen. Null when never
   * seen, or from a server that predates it.
   */
  attention_seen_at: z.string().nullable().default(null),
  /**
   * The owner's own mark on the window, from the orb on it. A mark this
   * client does not know reads as none rather than refusing the whole row.
   */
  flag: z.enum(["fine", "attention", "urgent"]).nullable().default(null).catch(null),
});

export type TilePlacement = z.infer<typeof TilePlacementSchema>;
export type SessionCreate = z.infer<typeof SessionCreateSchema>;
export type SessionPatch = z.infer<typeof SessionPatchSchema>;
export type SessionMove = z.infer<typeof SessionMoveSchema>;
export type SessionOut = z.infer<typeof SessionOutSchema>;
