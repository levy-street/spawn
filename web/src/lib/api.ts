import { z } from "zod";
import { CLIENT_INSTANCE_ID } from "@/lib/client-instance";
import type { GridLayout, Tile, TileWidget } from "@/lib/grid";
import { type ReleaseInfo, ReleaseSchema } from "@/lib/release";
import { type LayoutV3, MAX_TABS, type WorkspaceTab } from "@/lib/tabs";

/**
 * Typed REST helpers. Shapes mirror `/proto/README.md` exactly.
 *
 * All requests carry HTTP-only session cookies via `credentials: "include"`.
 * Errors are surfaced as `ApiError` so the caller (TanStack Query) can branch
 * on `status` / `code`.
 */

// Empty string means "use the current origin" — in deployed/tunnelled mode
// we go through Next.js rewrites, so /api/* is same-origin. In dev where the
// FastAPI server is on a different port, set NEXT_PUBLIC_SPAWN_API_URL.
const API_URL = process.env.NEXT_PUBLIC_SPAWN_API_URL ?? "";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public detail?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(
  path: string,
  init: RequestInit & { schema?: z.ZodType<T> } = {},
): Promise<T> {
  const { schema, headers, ...rest } = init;
  const res = await fetch(`${API_URL}${path}`, {
    // The browser owns Set-Cookie processing before this promise resolves.
    // Keeping the native response path and always including credentials lets
    // an ordinary authenticated response transparently renew spawn_session;
    // there is deliberately no client-side token or renewal timer here.
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      // Echoed as `origin` on the data-changed frames a mutation fans out,
      // so this tab can tell its own echo from another client's change.
      "X-Spawn-Client": CLIENT_INSTANCE_ID,
      // How many tabs this client reads. The server refuses a layout write
      // that would shrink a workspace of more tabs than that to eight or
      // fewer, which is all a client that says nothing could have read. Sent
      // on every request so that no layout write can leave it out.
      "X-Spawn-Max-Tabs": String(MAX_TABS),
      ...headers,
    },
    ...rest,
  });

  if (!res.ok) {
    let body: { code?: string; message?: string; detail?: unknown } | undefined;
    try {
      body = await res.json();
    } catch {
      // ignore
    }
    // FastAPI returns `{detail: "..."}` for HTTPException; surface that as the
    // human message so users don't just see a bare "Bad Request".
    const detailMsg = typeof body?.detail === "string" ? body.detail : undefined;
    throw new ApiError(
      res.status,
      body?.code ?? `http_${res.status}`,
      body?.message ?? detailMsg ?? res.statusText,
      body?.detail,
    );
  }

  if (res.status === 204) return undefined as T;
  const data = await res.json();
  return schema ? schema.parse(data) : (data as T);
}

// ---------- Schemas ----------

export const UserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  created_at: z.string(),
  email_verified_at: z.string().nullable().default(null),
  is_admin: z.boolean().default(false),
});
export type User = z.infer<typeof UserSchema>;

export const HostUpdateSchema = z.preprocess(
  (value) => value ?? {},
  z.object({
    state: z
      .enum(["current", "available", "updating", "failed", "unsupported", "unknown"])
      .catch("unknown"),
    latest_version: z
      .string()
      .nullish()
      .transform((value) => value ?? null),
    error: z
      .string()
      .nullish()
      .transform((value) => value ?? null),
    requested_at: z
      .string()
      .nullish()
      .transform((value) => value ?? null),
  }),
);
export type HostUpdate = z.infer<typeof HostUpdateSchema>;

export const HostUpdateResponseSchema = z.object({ update: HostUpdateSchema });
export type HostUpdateResponse = z.infer<typeof HostUpdateResponseSchema>;

export const HostLastDisconnectSchema = z
  .object({
    at: z.string().nullable(),
    reason: z
      .enum([
        "socket_closed",
        "superseded",
        "keepalive_timeout",
        "auth_rejected",
        "server_restart",
        "stale",
      ])
      .nullable(),
  })
  .nullable()
  .optional();

export const HostSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  os: z.string().nullable().optional(),
  arch: z.string().nullable().optional(),
  version: z.string().nullable().optional(),
  daemon_tree: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
  update: HostUpdateSchema,
  host_key_algorithm: z.literal("ed25519").nullable().optional(),
  // The key travels alone (mesh B5): any fingerprint shown or compared is
  // derived locally from it, never read off a server response.
  host_public_key: z.string().nullable().optional(),
  status: z.enum(["online", "offline"]),
  last_seen_at: z.string().nullable(),
  // Additive Phase C field. Older servers omit it; absence is deliberately
  // indistinguishable from an ordinary offline disconnect in the UI.
  last_disconnect: HostLastDisconnectSchema,
  session_count: z.number().int(),
  /** Mesh R9: chain-capable hosts refuse the legacy per-host endorsement path. */
  supports_account_chains: z.boolean().default(false),
  /** Since when the host's daemon has reported every session exit it sees,
   *  without a break; null for an older daemon (`lib/lost-session-restart.ts`). */
  reliable_exit_reports_since: z.string().nullable().optional(),
  /* Capacity. Every field is nullable and stays null for a daemon that
   * predates telemetry or runs with SPAWND_NO_TELEMETRY — the strip draws no
   * meter at all rather than an empty one, which says something different.
   * `cpu_bucket`/`mem_bucket` are meter segment counts in 0..5, never
   * percentages: the exact figures come from the host over `spawn.host.ctl`
   * and deliberately have no server code path (docs/TRUST.md). */
  cpu_cores: z.number().int().nullable().default(null),
  cpu_physical_cores: z.number().int().nullable().default(null),
  cpu_model: z.string().nullable().default(null),
  memory_bytes: z.number().int().nullable().default(null),
  gpu: z.string().nullable().default(null),
  cpu_bucket: z.number().int().min(0).max(5).nullable().default(null),
  mem_bucket: z.number().int().min(0).max(5).nullable().default(null),
  capacity_at: z.string().nullable().default(null),
});
export type Host = z.infer<typeof HostSchema>;

/**
 * One UTC day of fleet activity — a row of the server's `legion_days` rollup.
 * Sparse: quiet days are simply absent.
 */
export const ProfileDaySchema = z.object({
  day: z.string(),
  sessions_started: z.number().int().default(0),
  session_seconds: z.number().int().default(0),
  peak_sessions: z.number().int().default(0),
  peak_hosts_online: z.number().int().default(0),
});
export type ProfileDay = z.infer<typeof ProfileDaySchema>;

export const ProfileTotalsSchema = z.object({
  hosts: z.number().int().default(0),
  hosts_online: z.number().int().default(0),
  cores: z.number().int().default(0),
  memory_bytes: z.number().int().default(0),
  sessions_live: z.number().int().default(0),
  sessions_started: z.number().int().default(0),
  session_seconds: z.number().int().default(0),
  active_days: z.number().int().default(0),
  current_streak: z.number().int().default(0),
  longest_streak: z.number().int().default(0),
  peak_hosts_online: z.number().int().default(0),
  peak_sessions: z.number().int().default(0),
  first_day: z.string().nullable().default(null),
});
export type ProfileTotals = z.infer<typeof ProfileTotalsSchema>;

/** A foreground executable basename and how often it has been seen. */
export const ProfileAgentSchema = z.object({
  command: z.string(),
  count: z.number().int(),
});
export type ProfileAgent = z.infer<typeof ProfileAgentSchema>;

export const ProfileHostSchema = z.object({
  id: z.string(),
  name: z.string(),
  os: z.string().nullable().default(null),
  status: z.string(),
  cpu_cores: z.number().int().nullable().default(null),
  memory_bytes: z.number().int().nullable().default(null),
  gpu: z.string().nullable().default(null),
  session_count: z.number().int().default(0),
  created_at: z.string().nullable().default(null),
  last_seen_at: z.string().nullable().default(null),
});
export type ProfileHost = z.infer<typeof ProfileHostSchema>;

/** Everything the profile dialog draws (`GET /api/profile`). */
export const ProfileSchema = z.object({
  id: z.string(),
  email: z.string(),
  created_at: z.string(),
  email_verified_at: z.string().nullable().default(null),
  is_admin: z.boolean().default(false),
  totals: ProfileTotalsSchema,
  agents: z.array(ProfileAgentSchema).default([]),
  days: z.array(ProfileDaySchema).default([]),
  hosts: z.array(ProfileHostSchema).default([]),
  history_days: z.number().int(),
  /* The server's UTC day. The calendar is densified against this rather than
   * the browser's clock, so a viewer in UTC+13 colours the squares the streak
   * counter actually counted. */
  today: z.string(),
});
export type Profile = z.infer<typeof ProfileSchema>;

/** Availability of one agent definition on one host (`GET /api/hosts/{id}/agents`). */
export const HostAgentStatusSchema = z.object({
  agent_id: z.string(),
  agent_name: z.string(),
  agent_kind: z.string(),
  command: z.string(),
  install: z.string().nullable().optional(),
  installed: z.boolean().default(false),
  path: z.string().nullable().optional(),
  version: z.string().nullable().optional(),
  latest_version: z.string().nullable().optional(),
  update_available: z.boolean().nullable().optional(),
  error: z.string().nullable().optional(),
  auto_update: z.boolean().default(false),
  last_checked_at: z.string().nullable().optional(),
  last_auto_update_at: z.string().nullable().optional(),
  last_auto_update_error: z.string().nullable().optional(),
});
export type HostAgentStatus = z.infer<typeof HostAgentStatusSchema>;

export const HostAgentListSchema = z.object({
  agents: z.array(HostAgentStatusSchema).default([]),
});
export type HostAgentList = z.infer<typeof HostAgentListSchema>;

export const HostAgentInstallResultSchema = z.object({
  agent_id: z.string(),
  agent_name: z.string(),
  agent_kind: z.string(),
  command: z.string(),
  install: z.string().nullable().optional(),
  success: z.boolean(),
  exit_code: z.number().int().nullable().optional(),
  output: z.string().default(""),
  error: z.string().nullable().optional(),
  status: HostAgentStatusSchema.nullable().optional(),
});
export type HostAgentInstallResult = z.infer<typeof HostAgentInstallResultSchema>;

export const HostAgentPolicySchema = z.object({
  agent_id: z.string(),
  auto_update: z.boolean().default(false),
  last_checked_at: z.string().nullable().optional(),
  last_auto_update_at: z.string().nullable().optional(),
  last_auto_update_error: z.string().nullable().optional(),
});
export type HostAgentPolicy = z.infer<typeof HostAgentPolicySchema>;

export const RecentDirSchema = z.object({
  path: z.string(),
  last_used_at: z.string(),
});
export type RecentDir = z.infer<typeof RecentDirSchema>;

export const RecentDirsSchema = z.object({
  dirs: z.array(RecentDirSchema).default([]),
});
export type RecentDirs = z.infer<typeof RecentDirsSchema>;

export const SESSION_STATUSES = ["starting", "running", "exited", "killed"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export const SESSION_ACTIVITY_STATES = [
  "starting",
  "active",
  "quiet",
  "waiting",
  "input_sent",
  "exited",
  "killed",
  "unknown",
] as const;
export type SessionActivityState = (typeof SESSION_ACTIVITY_STATES)[number];

/**
 * The server's status is free text, and a newer server adds values (a window
 * being moved between hosts reads `moving`). One unknown value must not fail
 * the parse of every session list it appears in, so it reads as `starting`:
 * the window exists, and is not running here yet.
 */
export function knownSessionStatus(value: string): SessionStatus {
  return (SESSION_STATUSES as readonly string[]).includes(value)
    ? (value as SessionStatus)
    : "starting";
}

function knownActivityState(value: string): SessionActivityState {
  return (SESSION_ACTIVITY_STATES as readonly string[]).includes(value)
    ? (value as SessionActivityState)
    : "unknown";
}

/** A PTY on a host. Always the user's login shell in a chosen directory. */
export const SessionSchema = z.object({
  id: z.string().uuid(),
  name: z.string().nullable().default(null),
  host_id: z.string().uuid(),
  host_name: z.string().nullable().default(null),
  cwd: z.string(),
  status: z.string().transform(knownSessionStatus),
  started_at: z.string(),
  exited_at: z.string().nullable(),
  exit_code: z.number().int().nullable(),
  last_output_at: z.string().nullable().default(null),
  last_input_at: z.string().nullable().default(null),
  last_activity_at: z.string().nullable().default(null),
  activity_state: z.string().default("unknown").transform(knownActivityState),
  activity_label: z.string().default("Unknown"),
  /** Basename of the foreground process, reported by the daemon; null until
   * the worker reports one (old workers never do). */
  foreground_command: z.string().nullable().default(null),
  /**
   * The agent this window was opened as — what SPAWN D typed into its shell —
   * as opposed to `foreground_command`, which is whatever holds the terminal
   * this second. Null for a window opened as a plain shell, or one stopped
   * back to a prompt.
   */
  agent_id: z.string().uuid().nullable().default(null),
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
export type Session = z.infer<typeof SessionSchema>;

/** A launchable CLI tool definition — a shortcut, not a process. */
export const AgentSchema = z.object({
  id: z.string().uuid(),
  /** null = built-in (immutable). */
  owner_user_id: z.string().uuid().nullable(),
  name: z.string(),
  kind: z.string(),
  command: z.string(),
  env: z.record(z.string(), z.string()).default({}),
  install: z.string().nullable().optional(),
  /* How this CLI is told to stop asking permission ("yolo mode"): arguments
   * appended to `command`, environment merged over `env`, or both. Every tool
   * spells it differently and one (opencode) has no flag at all, so the
   * definition carries the spelling. Both empty = no such mode. */
  yolo_args: z.string().nullable().default(null),
  yolo_env: z.record(z.string(), z.string()).default({}),
  /** The signed-in user's own choice, not a property of the definition —
   *  built-ins are shared rows, and one account's yolo is not another's. */
  yolo: z.boolean().default(false),
});
export type Agent = z.infer<typeof AgentSchema>;

export interface AgentCreateInput {
  name: string;
  kind: string;
  command: string;
  env?: Record<string, string>;
  install?: string | null;
  yolo_args?: string | null;
  yolo_env?: Record<string, string>;
}

export type AgentUpdateInput = Partial<AgentCreateInput>;

export const SkillSchema = z.object({
  id: z.string().uuid(),
  owner_user_id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  content: z.string(),
  enabled_by_default: z.boolean().default(false),
  created_at: z.string(),
});
export type Skill = z.infer<typeof SkillSchema>;

export interface SkillCreateInput {
  name: string;
  description?: string;
  content: string;
  enabled_by_default?: boolean;
}

export type SkillUpdateInput = Partial<SkillCreateInput>;

export const SessionAccessSchema = z.object({
  session_id: z.string().uuid(),
  skills: z.array(SkillSchema).default([]),
});
export type SessionAccess = z.infer<typeof SessionAccessSchema>;

/**
 * A pane's non-session content. One kind this client does not know must not
 * fail the whole workspace: it parses as an inert widget, kept verbatim so a
 * layout saved from here carries it back unchanged. Both kinds keep fields
 * they do not name, for the same reason.
 */
export const TileWidgetSchema: z.ZodType<TileWidget> = z.union([
  z.looseObject({
    kind: z.literal("files"),
    host_id: z.string().uuid(),
    path: z.string(),
  }),
  z.looseObject({ kind: z.string().refine((kind) => kind !== "files") }),
]);

/** Grid layout v2: a 12×12 canvas of non-overlapping session tiles. */

export const TileSchema: z.ZodType<Tile> = z.object({
  session_id: z.string().uuid(),
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int(),
  h: z.number().int(),
  widget: TileWidgetSchema.optional(),
});

export const GridLayoutSchema: z.ZodType<GridLayout> = z.object({
  version: z.literal(3),
  tiles: z.array(TileSchema),
});

/** Layout v3: ordered named tabs, each wrapping one tile grid. */
export const WorkspaceTabSchema: z.ZodType<WorkspaceTab> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** The tab's own home: where a window added to this tab opens. Null (the
   *  pair moves together) inherits the workspace's. */
  host_id: z.string().nullable().default(null),
  cwd: z.string().nullable().default(null),
  layout: GridLayoutSchema,
});

export const LayoutV3Schema: z.ZodType<LayoutV3> = z.object({
  version: z.literal(3),
  active_tab: z.string().nullable().default(null),
  tabs: z.array(WorkspaceTabSchema).min(1),
});

export const WorkspaceIconSourceSchema = z
  .enum(["auto", "custom", "none"])
  .nullable()
  .default(null);
export type WorkspaceIconSource = z.infer<typeof WorkspaceIconSourceSchema>;

export const WorkspaceSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** The workspace's home: host and folder chosen at creation; new sessions
   *  default here so the folder is picked once. */
  host_id: z.string().uuid().nullable().default(null),
  cwd: z.string().nullable().default(null),
  layout: LayoutV3Schema,
  position: z.number().int().default(0),
  /** The workspace's mark: a small square raster as a self-contained data URL,
   *  found in its folder or chosen by its owner. Null draws the initials. */
  icon: z.string().nullable().default(null),
  /** Whether the mark is settled. Null means nobody has looked yet, which is
   *  what makes the browser scan the folder when the workspace opens. */
  icon_source: WorkspaceIconSourceSchema,
  /** Set -> the workspace is put away: out of the sidebar's list, and every
   *  session in it stopped. The layout is untouched — an archived workspace
   *  still names the same windows, they are simply not running. */
  archived_at: z.string().nullable().default(null),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Workspace = z.infer<typeof WorkspaceSchema>;

export const WorkspaceCreateResultSchema = z.object({
  workspace: WorkspaceSchema,
  session: SessionSchema.nullable().default(null),
});
export type WorkspaceCreateResult = z.infer<typeof WorkspaceCreateResultSchema>;

export const AuthResponseSchema = z.object({
  access_token: z.string(),
  user: UserSchema,
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;

export const DeviceStartResponseSchema = z.object({
  device_code: z.string(),
  user_code: z.string(),
  approval_nonce: z.string().length(43),
  verification_uri: z.string(),
  interval: z.number(),
  expires_in: z.number(),
});

export const DevicePendingResponseSchema = z.object({
  host_name: z.string(),
  approval_nonce: z.string().length(43),
  host_key_algorithm: z.literal("ed25519"),
  host_public_key: z.string(),
  host_key_fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9_-]{16}$/u),
  // The server may still relay legacy possession-SAS fields (sas_commit,
  // sas_host_nonce) for pre-fragment daemons; this client ignores them — the
  // host key is verified against the out-of-band `#k=` URL fragment instead,
  // with the full-fingerprint compare as the only fallback.
});
export type DevicePendingApproval = z.infer<typeof DevicePendingResponseSchema>;

// Unlike the pending review (whose fingerprint the daemon prints for the
// out-of-band compare), the approve echo carries the keys alone (mesh B5):
// the client verifies the echoed keys byte-for-byte and derives any
// fingerprint it needs locally.
export const DeviceApproveResponseSchema = DevicePendingResponseSchema.omit({
  host_key_fingerprint: true,
}).extend({
  browser_device_id: z.string().uuid(),
  browser_key_algorithm: z.literal("ed25519"),
  browser_public_key: z.string().length(43),
  // Present only when this key was already paired (re-pair): the Host row's
  // UUID, used to bind the local pin immediately. First pairings get null and
  // seed from /api/hosts once the daemon's poll creates the row.
  host_id: z.string().uuid().nullish(),
});
export type DeviceApproval = z.infer<typeof DeviceApproveResponseSchema>;

export const AuthProviderSchema = z.object({
  id: z.enum(["google", "microsoft", "github", "apple"]),
  name: z.string(),
});
export type AuthProvider = z.infer<typeof AuthProviderSchema>;

/** `GET /api/auth/config` — everything the auth/onboarding UI must know. */
export const AuthConfigSchema = z.object({
  providers: z.array(AuthProviderSchema).default([]),
  /** True only when the server actually enforces verification (mailer ready). */
  email_verification_required: z.boolean().default(false),
  invite_only: z.boolean().default(false),
});
export type AuthConfig = z.infer<typeof AuthConfigSchema>;

export const BrowserDeviceSchema = z.object({
  id: z.string().uuid(),
  key_algorithm: z.literal("ed25519"),
  // No fingerprint field (mesh B5): the roster derives display fingerprints
  // from this key locally (ed25519PublicKeyFingerprint), never from a
  // server-authored label.
  public_key: z.string().length(43),
  /** Recognition only; never a trust input. See the server model. */
  label: z.string().nullable().default(null),
  created_at: z.string(),
  /** Stamped each time this device's registration reconciles (every app load). */
  last_seen_at: z.string().nullable().default(null),
  /** When this device last actively asked to be approved (it tried to open an
   * agent session). Surfaces — and re-surfaces — the approval toast elsewhere. */
  approval_requested_at: z.string().nullable().default(null),
  revoked_at: z.string().nullable(),
  /** Which of the account's devices asked for the removal (attribution, R4). */
  revoked_by_device_id: z.string().nullable().default(null),
  /** The account root (pk_R): endorses + anchors, never connects. Filtered out
   * of connect/ceremony lists. */
  is_root: z.boolean().default(false),
});
export type BrowserDevice = z.infer<typeof BrowserDeviceSchema>;

export const HostPinUndeliveredReasonSchema = z.enum(["pin_limit", "invalid_chain", "other"]);
export type HostPinUndeliveredReason = z.infer<typeof HostPinUndeliveredReasonSchema>;

const HostPinRecordSchema = z
  .object({
    browser_device_id: z.string().uuid().optional(),
    // Accept the display endpoint's older device_id spelling while the server
    // half rolls out; all consumers see browser_device_id after normalization.
    device_id: z.string().uuid().optional(),
    delivered: z.boolean().default(true),
    undelivered_reason: HostPinUndeliveredReasonSchema.nullable().default(null),
  })
  .transform((pin, context) => {
    const browserDeviceId = pin.browser_device_id ?? pin.device_id;
    if (browserDeviceId === undefined) {
      context.addIssue({ code: "custom", message: "host pin has no browser device id" });
      return z.NEVER;
    }
    return {
      browser_device_id: browserDeviceId,
      delivered: pin.delivered,
      undelivered_reason: pin.undelivered_reason,
    };
  });

export const HostPinsResponseSchema = z
  .union([
    // Pre-Phase-D servers returned only live browser-device ids.
    z.array(z.string().uuid()),
    z.object({
      pins: z.array(z.union([z.string().uuid(), HostPinRecordSchema])),
      capacity: z.object({
        used: z.number().int().nonnegative(),
        max: z.number().int().positive(),
      }),
    }),
  ])
  .transform((response) => {
    if (Array.isArray(response)) {
      return {
        pins: response.map((browserDeviceId) => ({
          browser_device_id: browserDeviceId,
          delivered: true,
          undelivered_reason: null,
        })),
        capacity: null,
      };
    }
    return {
      pins: response.pins.map((pin) =>
        typeof pin === "string"
          ? { browser_device_id: pin, delivered: true, undelivered_reason: null }
          : pin,
      ),
      capacity: response.capacity,
    };
  });
export type HostPinsResponse = z.infer<typeof HostPinsResponseSchema>;

export const DeviceApprovalRequestSchema = z.object({
  id: z.string().uuid(),
  browser_device_id: z.string().uuid(),
  label: z.string().nullable().default(null),
  /** Re-derived from the key before it is signed over; shown for comparison. */
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9_-]{16}$/u),
  status: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
});
export type DeviceApprovalRequest = z.infer<typeof DeviceApprovalRequestSchema>;

/** Opaque ciphertext: the server stores it and cannot read it. */
export const TrustBundleSchema = z.object({
  sealed: z.string().min(1),
  revision: z.number().int().min(1),
  updated_at: z.string(),
});
export type TrustBundle = z.infer<typeof TrustBundleSchema>;

export const PasskeyCredentialSchema = z.object({
  id: z.string().uuid(),
  credential_id: z.string().min(1),
  label: z.string().nullable(),
  created_at: z.string(),
});
export type PasskeyCredential = z.infer<typeof PasskeyCredentialSchema>;

/** A provider account that can sign in to this one. */
export const LinkedSignInSchema = z.object({
  id: z.string(),
  provider: z.string(),
  name: z.string(),
  email: z.string(),
  created_at: z.string(),
  last_login_at: z.string().nullable(),
});
export type LinkedSignIn = z.infer<typeof LinkedSignInSchema>;

// ---------- Endpoints ----------

export const auth = {
  signup: (body: { email: string; password: string; invite?: string | null }) =>
    api("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify(body),
      schema: AuthResponseSchema,
    }),
  login: (body: { email: string; password: string }) =>
    api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
      schema: AuthResponseSchema,
    }),
  logout: () => api<void>("/api/auth/logout", { method: "POST" }),
  signOutEverywhere: () =>
    api("/api/auth/sign-out-everywhere", {
      method: "POST",
      body: JSON.stringify({}),
      schema: z.object({ access_token: z.string() }),
    }),
  linkedSignIns: () =>
    api("/api/auth/linked-sign-ins", { method: "GET", schema: z.array(LinkedSignInSchema) }),
  /** Ends every other session. Refused with `password_required` for the last one. */
  removeLinkedSignIn: (id: string, password?: string) =>
    api(`/api/auth/linked-sign-ins/${encodeURIComponent(id)}/remove`, {
      method: "POST",
      body: JSON.stringify(password === undefined ? {} : { password }),
      schema: z.object({ access_token: z.string() }),
    }),
  /** Always succeeds, whether or not the address has an account. */
  requestPasswordReset: (email: string) =>
    api<void>("/api/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),
  confirmPasswordReset: (body: { token: string; new_password: string }) =>
    api("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify(body),
      // Absent from a server that does not remove any.
      schema: AuthResponseSchema.extend({
        removed_sign_ins: z.array(LinkedSignInSchema).optional(),
      }),
    }),
  requestEmailVerification: () => api<void>("/api/auth/verify-email/request", { method: "POST" }),
  confirmEmailVerification: (token: string) =>
    api("/api/auth/verify-email/confirm", {
      method: "POST",
      body: JSON.stringify({ token }),
      schema: z.object({ user: UserSchema }),
    }),
  me: () =>
    api("/api/me", {
      method: "GET",
      schema: z.object({ user: UserSchema }),
    }),
  config: () =>
    api("/api/auth/config", {
      method: "GET",
      schema: AuthConfigSchema,
    }),
  approveDevice: (
    body: {
      user_code?: string;
      approval_ref?: string;
      approval_nonce: string;
      host_key_algorithm: "ed25519";
      host_public_key: string;
      host_key_fingerprint: string;
      browser_device_id: string;
      browser_key_algorithm: "ed25519";
      browser_public_key: string;
      browser_key_fingerprint: string;
      signature: string;
    },
    signal?: AbortSignal,
  ) =>
    api("/api/auth/device/approve", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      schema: DeviceApproveResponseSchema,
    }),
  pendingDevice: (body: { user_code?: string; approval_ref?: string }, signal?: AbortSignal) =>
    api("/api/auth/device/pending", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      schema: DevicePendingResponseSchema,
    }),
};

export const hosts = {
  list: () =>
    api("/api/hosts", {
      method: "GET",
      schema: z.array(HostSchema),
    }),
  get: (id: string) =>
    api(`/api/hosts/${id}`, {
      method: "GET",
      schema: HostSchema,
    }),
  rename: (id: string, name: string) =>
    api(`/api/hosts/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
      schema: HostSchema,
    }),
  update: (id: string) =>
    api(`/api/hosts/${id}/update`, {
      method: "POST",
      schema: HostUpdateResponseSchema,
    }),
  remove: (id: string) => api<void>(`/api/hosts/${id}`, { method: "DELETE" }),
  /** Availability of every agent definition on this host. */
  agents: (id: string) =>
    api(`/api/hosts/${id}/agents`, {
      method: "GET",
      schema: HostAgentListSchema,
    }),
  installAgent: (id: string, agentId: string) =>
    api(`/api/hosts/${id}/agents/${agentId}/install`, {
      method: "POST",
      schema: HostAgentInstallResultSchema,
    }),
  updateAgentPolicy: (id: string, agentId: string, body: { auto_update?: boolean }) =>
    api(`/api/hosts/${id}/agents/${agentId}/policy`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: HostAgentPolicySchema,
    }),
  /** Recently used session directories on this host, newest first (max 8). */
  recentDirs: (id: string) =>
    api(`/api/hosts/${id}/recent-dirs`, {
      method: "GET",
      schema: RecentDirsSchema,
    }),
};

export const browserDevices = {
  register: (body: {
    key_algorithm: "ed25519";
    public_key: string;
    signature: string;
    label?: string | null;
    /** Registers the account ROOT (mesh stage 5): at most one per account. */
    is_root?: boolean;
  }) =>
    api("/api/browser-devices/register", {
      method: "POST",
      body: JSON.stringify(body),
      schema: BrowserDeviceSchema,
    }),
  list: () =>
    api("/api/browser-devices", {
      method: "GET",
      schema: z.array(BrowserDeviceSchema),
    }),
  /** The account's PERMANENT key deny-list (R10 tombstones). Corroboration
   * data for destructive revocation-claim handling (hardening B2): the roster
   * is mutable, this table is add-only, so a claim must appear in BOTH before
   * the client rotates the sealed root over it. */
  revokedKeys: () =>
    api("/api/browser-devices/revoked-keys", {
      method: "GET",
      schema: z.array(
        z.object({
          public_key: z.string().length(43),
          key_algorithm: z.string(),
          revoked_at: z.string(),
        }),
      ),
    }),
  rename: (deviceId: string, label: string | null) =>
    api(`/api/browser-devices/${deviceId}`, {
      method: "PATCH",
      body: JSON.stringify({ label }),
      schema: BrowserDeviceSchema,
    }),
  revoke: (deviceId: string, expectedPublicKey: string, revokedByDeviceId?: string | null) =>
    api(`/api/browser-devices/${deviceId}/revoke`, {
      method: "POST",
      body: JSON.stringify({
        expected_public_key: expectedPublicKey,
        revoked_by_device_id: revokedByDeviceId ?? null,
      }),
      schema: BrowserDeviceSchema,
    }),
  /** Hard-deletes this account's revoked device tombstones. */
  prune: () =>
    api("/api/browser-devices/prune", {
      method: "POST",
      schema: z.object({ pruned: z.number().int() }),
    }),
  /** This (unapproved) device asks out loud to be approved — other devices'
   * roster poll surfaces, or re-surfaces, the approval toast. Advisory only. */
  requestApproval: (deviceId: string, publicKey: string) =>
    api(`/api/browser-devices/${deviceId}/request-approval`, {
      method: "POST",
      body: JSON.stringify({ public_key: publicKey }),
      schema: BrowserDeviceSchema,
    }),
};

export const AdminUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  created_at: z.string(),
  email_verified_at: z.string().nullable().default(null),
  is_admin: z.boolean().default(false),
  host_count: z.number().int().default(0),
  session_count: z.number().int().default(0),
  browser_device_count: z.number().int().default(0),
});
export type AdminUser = z.infer<typeof AdminUserSchema>;

export const AdminInviteSchema = z.object({
  id: z.string().uuid(),
  email: z.string().nullable().default(null),
  state: z.enum(["pending", "used", "expired", "revoked"]),
  expires_at: z.string(),
  created_at: z.string(),
  used_at: z.string().nullable().default(null),
  created_by_user_id: z.string().nullable().default(null),
  used_by_user_id: z.string().nullable().default(null),
  /** Present only in the response that created the invite — never on reload. */
  url: z.string().nullable().default(null),
});
export type AdminInvite = z.infer<typeof AdminInviteSchema>;

/** One person waiting for an invite, as the admin surface sees them. */
export const AdminWaitlistEntrySchema = z.object({
  id: z.string().uuid(),
  email: z.string(),
  source: z.string().nullable().default(null),
  created_at: z.string(),
  invited_at: z.string().nullable().default(null),
  invite_id: z.string().nullable().default(null),
  invite_state: z.enum(["pending", "used", "expired", "revoked"]).nullable().default(null),
  has_account: z.boolean().default(false),
});
export type AdminWaitlistEntry = z.infer<typeof AdminWaitlistEntrySchema>;

export const AdminMailStatusSchema = z.object({
  backend: z.string(),
  delivering: z.boolean(),
  from_address: z.string(),
  smtp_host: z.string().nullable().default(null),
});
export type AdminMailStatus = z.infer<typeof AdminMailStatusSchema>;

export const AdminEmailSchema = z.object({
  id: z.string().uuid(),
  to_email: z.string(),
  subject: z.string(),
  kind: z.string(),
  status: z.enum(["sent", "failed", "not_delivered"]),
  error: z.string().nullable().default(null),
  /** Stored with reset/invite credentials stripped — see mail.redact_credentials. */
  body_redacted: z.string().default(""),
  created_at: z.string(),
});
export type AdminEmail = z.infer<typeof AdminEmailSchema>;

export const admin = {
  mailStatus: () => api("/api/admin/mail", { method: "GET", schema: AdminMailStatusSchema }),
  emails: () => api("/api/admin/emails", { method: "GET", schema: z.array(AdminEmailSchema) }),
  sendTestEmail: (to?: string | null) =>
    api("/api/admin/emails/test", {
      method: "POST",
      body: JSON.stringify({ to: to || null }),
      schema: AdminEmailSchema,
    }),
  users: () => api("/api/admin/users", { method: "GET", schema: z.array(AdminUserSchema) }),
  invites: () => api("/api/admin/invites", { method: "GET", schema: z.array(AdminInviteSchema) }),
  createInvite: (body: { email?: string | null; ttl_hours?: number | null }) =>
    api("/api/admin/invites", {
      method: "POST",
      body: JSON.stringify(body),
      schema: AdminInviteSchema,
    }),
  revokeInvite: (id: string) =>
    api(`/api/admin/invites/${id}/revoke`, { method: "POST", schema: AdminInviteSchema }),
  waitlist: () =>
    api("/api/admin/waitlist", { method: "GET", schema: z.array(AdminWaitlistEntrySchema) }),
  /** Mints an invite for the entry's address and mails it; the link comes back once. */
  inviteFromWaitlist: (id: string, body: { ttl_hours?: number | null } = {}) =>
    api(`/api/admin/waitlist/${id}/invite`, {
      method: "POST",
      body: JSON.stringify(body),
      schema: AdminInviteSchema,
    }),
  removeFromWaitlist: (id: string) => api<void>(`/api/admin/waitlist/${id}`, { method: "DELETE" }),
};

export const WaitlistJoinSchema = z.object({ ok: z.boolean() });

export const waitlist = {
  /**
   * Public. The answer is the same whatever the address's standing — new,
   * already listed, already an account — so nothing can be learned from it.
   */
  join: (body: { email: string; source?: string | null }) =>
    api("/api/waitlist", {
      method: "POST",
      body: JSON.stringify(body),
      schema: WaitlistJoinSchema,
    }),
};

export const profile = {
  get: () => api("/api/profile", { method: "GET", schema: ProfileSchema }),
};

export const release = {
  get: (): Promise<ReleaseInfo> =>
    api("/api/release", {
      method: "GET",
      cache: "no-store",
      schema: ReleaseSchema,
    }),
};

export const account = {
  createIdentityCode: (audience: string) =>
    api("/api/identity-codes/account", {
      method: "POST",
      body: JSON.stringify({ audience }),
      schema: z.object({
        code: z.string().regex(/^sda_[A-Za-z0-9_-]{32}$/),
        expires_in: z.number().int().positive().max(300),
      }),
    }),
  /** Permanently deletes the signed-in account and everything it owns. */
  remove: (body: { confirm_email: string; password?: string }) =>
    api<void>("/api/account/delete", { method: "POST", body: JSON.stringify(body) }),
};

/** One relayed host-key introduction (mesh R7); untrusted until the joiner
 * verifies its signature against the ceremony-pinned initiator key. */
export const PairingIntroductionSchema = z.object({
  host_id: z.string(),
  host_name: z.string(),
  host_public_key: z.string().length(43),
  signature: z.string().length(86),
});
export type PairingIntroduction = z.infer<typeof PairingIntroductionSchema>;

/** One relayed device-key introduction (continuous gossip bootstrap); untrusted
 * until the joiner verifies it against the ceremony-pinned initiator key. */
export const PairingDeviceIntroductionSchema = z.object({
  device_id: z.string(),
  device_label: z.string(),
  device_public_key: z.string().length(43),
  signature: z.string().length(86),
});
export type PairingDeviceIntroduction = z.infer<typeof PairingDeviceIntroductionSchema>;

const PairingStateSchema = z.object({
  id: z.string(),
  initiator_device_id: z.string(),
  joiner_device_id: z.string(),
  initiator_public_key: z.string(),
  initiator_commit: z.string(),
  joiner_public_key: z.string().nullable().optional(),
  joiner_nonce: z.string().nullable().optional(),
  initiator_nonce: z.string().nullable().optional(),
  introductions: z.array(PairingIntroductionSchema).nullable().optional(),
  device_introductions: z.array(PairingDeviceIntroductionSchema).nullable().optional(),
  created_at: z.string(),
  expires_at: z.string(),
});
export type PairingState = z.infer<typeof PairingStateSchema>;

/** One durable broadcast introduction as served; untrusted until verified
 * against a FIRSTHAND copy of the publisher's key. */
export const HostIntroductionRowSchema = z.object({
  id: z.string(),
  publisher_device_id: z.string(),
  publisher_public_key: z.string().length(43),
  host_id: z.string(),
  host_name: z.string(),
  host_public_key: z.string().length(43),
  signature: z.string().length(86),
  created_at: z.string(),
});
export type HostIntroductionRow = z.infer<typeof HostIntroductionRowSchema>;

/** One durable root-key introduction as served; untrusted until verified
 * against a FIRSTHAND copy of the introducer's key (mesh §4.1). */
export const RootIntroductionRowSchema = z.object({
  id: z.string(),
  introducer_device_id: z.string(),
  introducer_public_key: z.string().length(43),
  root_public_key: z.string().length(43),
  signature: z.string().length(86),
  created_at: z.string(),
  updated_at: z.string(),
});
export type RootIntroductionRow = z.infer<typeof RootIntroductionRowSchema>;

export const trust = {
  /** null when this account has never sealed a bundle. */
  getBundle: () =>
    api("/api/trust/bundle", {
      method: "GET",
      schema: TrustBundleSchema.nullable(),
    }),
  /**
   * `expectedRevision` must be the revision the bundle was read at, or omitted
   * when creating the first one. The server refuses a blind overwrite so a
   * stale device cannot drop host keys another device added.
   */
  putBundle: (sealed: string, expectedRevision?: number) =>
    api("/api/trust/bundle", {
      method: "PUT",
      body: JSON.stringify({ sealed, expected_revision: expectedRevision ?? null }),
      schema: TrustBundleSchema,
    }),
  /** Abandon the sealed bundle (removing the last passkey). Forgets recovery
   * material only — never grants or restores anything. `expectedRevision` must
   * be the revision the bundle was read at: the server 409s a mismatch, so a
   * delete racing another device's enrollment (its putBundle landed, its
   * addPasskey had not yet) cannot strand that credential without its bundle. */
  deleteBundle: (expectedRevision: number) =>
    api<void>(`/api/trust/bundle?expected_revision=${encodeURIComponent(expectedRevision)}`, {
      method: "DELETE",
    }),
  listPasskeys: () =>
    api("/api/trust/passkeys", {
      method: "GET",
      schema: z.array(PasskeyCredentialSchema),
    }),
  addPasskey: (credentialId: string, label?: string) =>
    api("/api/trust/passkeys", {
      method: "POST",
      body: JSON.stringify({ credential_id: credentialId, label: label ?? null }),
      schema: PasskeyCredentialSchema,
    }),
  removePasskey: (id: string) =>
    api(`/api/trust/passkeys/${id}`, { method: "DELETE", schema: z.unknown() }),
  /** Delivery and capacity state for every browser approval held by a host. */
  hostPinStatus: (hostId: string) =>
    api(`/api/trust/hosts/${hostId}/pins`, {
      method: "GET",
      schema: HostPinsResponseSchema,
    }),
  /** Browser device IDs whose pin this host has confirmed: what it admits
   * today, for per-host questions (which hosts an approval signed here can
   * reach). Whether the ACCOUNT approved a device is a different question that
   * also counts pins a host has not confirmed — see `pinStanding` in
   * lib/trust-roster.ts (#138). */
  hostPins: async (hostId: string) => {
    const response = await api(`/api/trust/hosts/${hostId}/pins`, {
      method: "GET",
      schema: HostPinsResponseSchema,
    });
    return response.pins.filter((pin) => pin.delivered).map((pin) => pin.browser_device_id);
  },
  /**
   * Pin records with provenance for the Access screen's host rows: `direct`
   * means the pin came from the possess ceremony itself. Display only —
   * admission stays daemon-side.
   */
  hostPinDetails: (hostId: string) =>
    api(`/api/trust/hosts/${hostId}/pin-details`, {
      method: "GET",
      schema: z.array(
        z.object({
          device_id: z.string(),
          direct: z.boolean(),
          created_at: z.string(),
        }),
      ),
    }),
  /**
   * Endorsements naming this device, so it can verify them locally and learn
   * its hosts' true keys. Every field is server-claimed; the caller verifies.
   */
  endorsementsFor: (endorsedDeviceId: string) =>
    api(`/api/trust/endorsements?endorsed_device_id=${encodeURIComponent(endorsedDeviceId)}`, {
      method: "GET",
      schema: z.array(
        z.object({
          host_id: z.string(),
          host_name: z.string(),
          host_public_key: z.string(),
          endorser_device_id: z.string(),
          endorser_public_key: z.string(),
          endorser_label: z.string().nullable().optional(),
          signature: z.string(),
        }),
      ),
    }),
  /**
   * Live knocks from devices waiting to be admitted. A device that opens the
   * app after the knock still sees it here, which is what makes the live frame
   * an accelerator rather than the mechanism.
   */
  listDeviceApprovals: () =>
    api("/api/trust/device-approvals", {
      method: "GET",
      schema: z.array(DeviceApprovalRequestSchema),
    }),
  requestDeviceApproval: (browserDeviceId: string) =>
    api("/api/trust/device-approvals", {
      method: "POST",
      body: JSON.stringify({ browser_device_id: browserDeviceId }),
      schema: DeviceApprovalRequestSchema,
    }),
  denyDeviceApproval: (requestId: string) =>
    api(`/api/trust/device-approvals/${encodeURIComponent(requestId)}/deny`, {
      method: "POST",
      schema: DeviceApprovalRequestSchema,
    }),
  endorse: (body: {
    host_id: string;
    endorser_device_id: string;
    endorsed_device_id: string;
    signature: string;
  }) =>
    api("/api/trust/endorsements", {
      method: "POST",
      body: JSON.stringify(body),
      schema: z.object({
        host_id: z.string(),
        endorsed_device_id: z.string(),
        endorser_device_id: z.string(),
        created_at: z.string(),
      }),
    }),

  // ----- device mesh: account-scoped endorsements (§3) -----

  /**
   * Every account-scoped endorsement edge, for a device to assemble the carried
   * chain it presents on connect. Server-claimed; the daemon re-verifies each.
   */
  accountEndorsements: () =>
    api("/api/trust/account-endorsements", {
      method: "GET",
      schema: z.array(
        z.object({
          endorser_device_id: z.string(),
          endorser_public_key: z.string(),
          endorsed_device_id: z.string(),
          endorsed_public_key: z.string(),
          signature: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
  createAccountEndorsement: (body: {
    endorser_device_id: string;
    endorsed_device_id: string;
    signature: string;
  }) =>
    api("/api/trust/account-endorsements", {
      method: "POST",
      body: JSON.stringify(body),
      schema: z.object({
        id: z.string(),
        endorser_device_id: z.string(),
        endorsed_device_id: z.string(),
        created_at: z.string(),
      }),
    }),

  // ----- device mesh: browser↔browser add-device SAS ceremony (§4) -----

  startPairing: (body: {
    initiator_device_id: string;
    joiner_device_id: string;
    initiator_public_key: string;
    initiator_commit: string;
  }) =>
    api("/api/trust/pairing", {
      method: "POST",
      body: JSON.stringify(body),
      schema: z.object({ id: z.string(), expires_at: z.string() }),
    }),
  listPairings: (deviceId: string) =>
    api(`/api/trust/pairing?device_id=${encodeURIComponent(deviceId)}`, {
      method: "GET",
      schema: z.array(PairingStateSchema),
    }),
  contributePairing: (id: string, body: { joiner_public_key: string; joiner_nonce: string }) =>
    api(`/api/trust/pairing/${id}/contribute`, {
      method: "POST",
      body: JSON.stringify(body),
      schema: PairingStateSchema,
    }),
  revealPairing: (id: string, body: { initiator_nonce: string }) =>
    api(`/api/trust/pairing/${id}/reveal`, {
      method: "POST",
      body: JSON.stringify(body),
      schema: PairingStateSchema,
    }),
  cancelPairing: (id: string) =>
    api(`/api/trust/pairing/${id}`, { method: "DELETE", schema: z.unknown() }),
  /** Initiator only in practice: the signatures bind ITS key; a joiner-posted
   * list would verify for no one. Set-once on the relay. */
  postPairingIntroductions: (
    id: string,
    introductions: PairingIntroduction[],
    deviceIntroductions: PairingDeviceIntroduction[] = [],
  ) =>
    api(`/api/trust/pairing/${id}/introductions`, {
      method: "POST",
      body: JSON.stringify({
        introductions,
        device_introductions: deviceIntroductions,
      }),
      schema: PairingStateSchema,
    }),
  /** The durable broadcast store (continuous gossip): every live introduction
   * for this account, minus rows from revoked publishers. */
  listHostIntroductions: () =>
    api("/api/trust/host-introductions", {
      method: "GET",
      schema: z.array(HostIntroductionRowSchema),
    }),
  /** Publish (or idempotently re-publish) one broadcast introduction. */
  publishHostIntroduction: (body: {
    publisher_device_id: string;
    host_id: string;
    host_name: string;
    host_public_key: string;
    signature: string;
  }) =>
    api("/api/trust/host-introductions", {
      method: "POST",
      body: JSON.stringify(body),
      schema: HostIntroductionRowSchema,
    }),
  /** The durable root-introduction store (mesh §4.1 provenance channel):
   * every live introduction of pk_R, minus rows from revoked introducers. */
  listRootIntroductions: () =>
    api("/api/trust/root-introductions", {
      method: "GET",
      schema: z.array(RootIntroductionRowSchema),
    }),
  /** Publish (or idempotently re-publish) this device's root introduction;
   * publishing a successor key replaces this introducer's own row. */
  publishRootIntroduction: (body: {
    introducer_device_id: string;
    root_public_key: string;
    signature: string;
  }) =>
    api("/api/trust/root-introductions", {
      method: "POST",
      body: JSON.stringify(body),
      schema: RootIntroductionRowSchema,
    }),
};

export const sessions = {
  list: (params?: { host_id?: string }) => {
    const search = new URLSearchParams();
    if (params?.host_id) search.set("host_id", params.host_id);
    const qs = search.size ? `?${search.toString()}` : "";
    return api(`/api/sessions${qs}`, {
      method: "GET",
      schema: z.array(SessionSchema),
    });
  },
  get: (id: string) =>
    api(`/api/sessions/${id}`, {
      method: "GET",
      schema: SessionSchema,
    }),
  /**
   * The daemon always spawns the login shell in `cwd` — no argv/env here.
   * `workspace_id` transactionally appends a tile to that workspace; omit
   * `tile` to let the server auto-place.
   */
  create: (body: {
    host_id: string;
    cwd: string;
    name?: string;
    /** The agent this window is being opened as, when it is being opened as
     *  one: the type a duplicate of it reproduces. */
    agent_id?: string | null;
    /** The conversation that agent is being started with, for a restart to
     *  resume. Only meaningful with `agent_id`. */
    agent_session_id?: string | null;
    skill_ids?: string[];
    workspace_id?: string;
    tile?: { x: number; y: number; w: number; h: number };
  }) =>
    api("/api/sessions", {
      method: "POST",
      body: JSON.stringify(body),
      schema: SessionSchema,
    }),
  update: (
    id: string,
    body: {
      name?: string | null;
      agent_id?: string | null;
      agent_session_id?: string | null;
      /** The owner's mark; null clears it. "fine" also marks the window seen. */
      flag?: "fine" | "attention" | "urgent" | null;
    },
  ) =>
    api(`/api/sessions/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: SessionSchema,
    }),
  rename: (id: string, name: string | null) => sessions.update(id, { name }),
  /** Respawns the shell in the session's cwd. `expectedStartedAt` names the
   *  run meant (the `started_at` seen, as served): the server answers 409
   *  `restart_conflict` when the window has started again since. */
  restart: (id: string, expectedStartedAt?: string) =>
    api(`/api/sessions/${id}/restart`, {
      method: "POST",
      body: JSON.stringify(
        expectedStartedAt === undefined ? {} : { expected_started_at: expectedStartedAt },
      ),
      schema: SessionSchema,
    }),
  /**
   * Run the same window on another host, in `cwd` there: the row — id, name,
   * agent, skills — stays, and a fresh login shell replaces the old one.
   * `expected_host_id` is where this client saw the window; a window moved
   * meanwhile from somewhere else is refused (`move_conflict`) rather than
   * moved twice. `agent_id` is the agent this client starts there, which
   * types a window nothing recorded as one; `agent_session_id` names the new
   * conversation, or none.
   */
  move: (
    id: string,
    body: {
      host_id: string;
      cwd: string;
      expected_host_id: string;
      agent_id?: string | null;
      agent_session_id?: string | null;
    },
  ) =>
    api(`/api/sessions/${id}/move`, {
      method: "POST",
      body: JSON.stringify(body),
      schema: SessionSchema,
    }),
  /** The owner has this window in front of them now: clears its attention
   *  badge here and, through the server's data frame, on every other device. */
  seen: (id: string) =>
    api(`/api/sessions/${id}/seen`, {
      method: "POST",
      schema: SessionSchema,
    }),
  /** Kill + hard delete. */
  remove: (id: string) => api<void>(`/api/sessions/${id}`, { method: "DELETE" }),
};

export const sessionAccess = {
  get: (sessionId: string) =>
    api(`/api/sessions/${sessionId}/access`, {
      method: "GET",
      schema: SessionAccessSchema,
    }),
  update: (sessionId: string, body: { skill_ids?: string[] }) =>
    api(`/api/sessions/${sessionId}/access`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: SessionAccessSchema,
    }),
};

/** A template tile's payload: what it launches when instantiated. */
export const TemplateRunSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shell"), command: z.null().optional() }),
  z.object({ kind: z.literal("agent"), command: z.string().min(1) }),
  z.object({ kind: z.literal("files"), command: z.null().optional() }),
]);
export type TemplateRun = z.infer<typeof TemplateRunSchema>;

export const TemplateTileSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int(),
  h: z.number().int(),
  run: TemplateRunSchema,
});
export type TemplateTile = z.infer<typeof TemplateTileSchema>;

export const WorkspaceTemplateSpecSchema = z.object({
  version: z.literal(2),
  tabs: z
    .array(z.object({ name: z.string(), tiles: z.array(TemplateTileSchema).default([]) }))
    .min(1)
    .max(MAX_TABS),
});
export type WorkspaceTemplateSpec = z.infer<typeof WorkspaceTemplateSpecSchema>;

export const WorkspaceTemplateSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  /** The folder the template remembers; instantiation goes straight there. */
  host_id: z.string().uuid().nullable().default(null),
  cwd: z.string().nullable().default(null),
  spec: WorkspaceTemplateSpecSchema,
  /** The mark the saved workspace was wearing: a small square raster as a self-contained data URL,
   *  found in its folder or chosen by its owner. Null draws the initials. */
  icon: z.string().nullable().default(null),
  /** Whether the mark is settled. Null means nobody has looked yet, which is
   *  what makes the browser scan the folder when the workspace opens. */
  icon_source: WorkspaceIconSourceSchema,
  created_at: z.string(),
  updated_at: z.string(),
});
export type WorkspaceTemplate = z.infer<typeof WorkspaceTemplateSchema>;

export const workspaces = {
  /** Active workspaces ordered by `position`; `{archived: true}` returns the
   *  archived ones instead, most recently archived first. The two never mix. */
  list: (params?: { archived?: boolean }) => {
    const qs = params?.archived ? "?archived=true" : "";
    return api(`/api/workspaces${qs}`, {
      method: "GET",
      schema: z.array(WorkspaceSchema),
    });
  },
  get: (id: string) =>
    api(`/api/workspaces/${id}`, {
      method: "GET",
      schema: WorkspaceSchema,
    }),
  /**
   * `first_session` atomically creates the workspace plus one full-canvas
   * shell. Pass `host_id`/`cwd` instead to create it empty but homed — the
   * tab opens on its empty state and panes added later start in that folder.
   */
  create: (body?: {
    name?: string;
    first_session?: {
      host_id: string;
      cwd: string;
      agent_id?: string | null;
      agent_session_id?: string | null;
      skill_ids?: string[];
    };
    host_id?: string;
    cwd?: string;
    icon?: string | null;
    icon_source?: WorkspaceIconSource;
  }) =>
    api("/api/workspaces", {
      method: "POST",
      body: JSON.stringify(body ?? {}),
      schema: WorkspaceCreateResultSchema,
    }),
  update: (
    id: string,
    body: {
      name?: string;
      layout?: LayoutV3;
      position?: number;
      host_id?: string;
      cwd?: string;
      /** Present clears or sets the mark; absent leaves it. */
      icon?: string | null;
      icon_source?: WorkspaceIconSource;
    },
  ) =>
    api(`/api/workspaces/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: WorkspaceSchema,
    }),
  /**
   * Put the workspace away: its shape (tabs, tile geometry, each pane's
   * host/folder/skills) is captured, then its sessions are killed. Reversible
   * via `unarchive` — unlike `remove`, which keeps nothing.
   */
  archive: (id: string) =>
    api(`/api/workspaces/${id}/archive`, { method: "POST", schema: WorkspaceSchema }),
  /**
   * Bring it back: every window restarts where it stopped, under the same id,
   * and the workspace returns to the sidebar slot it left from. A window whose
   * host is offline stays stopped and can be started from its own window.
   */
  unarchive: (id: string) =>
    api(`/api/workspaces/${id}/unarchive`, { method: "POST", schema: WorkspaceSchema }),
  /** Kills and deletes every session referenced by its tiles. Confirm first. */
  remove: (id: string) => api<void>(`/api/workspaces/${id}`, { method: "DELETE" }),
};

export const workspaceTemplates = {
  /** Ordered by name. */
  list: () =>
    api("/api/workspace-templates", {
      method: "GET",
      schema: z.array(WorkspaceTemplateSchema),
    }),
  create: (body: {
    name: string;
    host_id?: string;
    cwd?: string;
    spec: WorkspaceTemplateSpec;
    icon?: string | null;
    icon_source?: WorkspaceIconSource;
  }) =>
    api("/api/workspace-templates", {
      method: "POST",
      body: JSON.stringify(body),
      schema: WorkspaceTemplateSchema,
    }),
  update: (
    id: string,
    body: {
      name?: string;
      host_id?: string;
      cwd?: string;
      spec?: WorkspaceTemplateSpec;
      icon?: string | null;
      icon_source?: WorkspaceIconSource;
    },
  ) =>
    api(`/api/workspace-templates/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: WorkspaceTemplateSchema,
    }),
  remove: (id: string) => api<void>(`/api/workspace-templates/${id}`, { method: "DELETE" }),
};

export const agents = {
  list: () =>
    api("/api/agents", {
      method: "GET",
      schema: z.array(AgentSchema),
    }),
  create: (body: AgentCreateInput) =>
    api("/api/agents", {
      method: "POST",
      body: JSON.stringify(body),
      schema: AgentSchema,
    }),
  update: (id: string, body: AgentUpdateInput) =>
    api(`/api/agents/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: AgentSchema,
    }),
  remove: (id: string) => api<void>(`/api/agents/${id}`, { method: "DELETE" }),
  /** The caller's own settings for an agent. Accepts built-ins, which the
   *  definition PATCH above refuses: the row written is this user's. */
  setPreferences: (id: string, body: { yolo?: boolean }) =>
    api(`/api/agents/${id}/preferences`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: AgentSchema,
    }),
};

export const skills = {
  list: () =>
    api("/api/skills", {
      method: "GET",
      schema: z.array(SkillSchema),
    }),
  create: (body: SkillCreateInput) =>
    api("/api/skills", {
      method: "POST",
      body: JSON.stringify(body),
      schema: SkillSchema,
    }),
  update: (id: string, body: SkillUpdateInput) =>
    api(`/api/skills/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
      schema: SkillSchema,
    }),
  remove: (id: string) => api<void>(`/api/skills/${id}`, { method: "DELETE" }),
};

export { API_URL };
