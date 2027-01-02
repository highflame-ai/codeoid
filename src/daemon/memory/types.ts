/**
 * Memory module types — episode-structured virtual context for Claude sessions.
 *
 * An episode is the atomic unit of memory: one tool call (with surrounding
 * assistant reasoning and user intent) or one user-turn / assistant-turn pair.
 * Episodes are stored verbatim — never summarized — and retrieved by semantic
 * similarity, keyword match, recency, and path overlap.
 */

export type EpisodeKind =
  | "user_turn"        // A user message (standalone, no tool)
  | "assistant_turn"   // An assistant reply (standalone, no tool)
  | "tool_call"        // A tool call + result + surrounding reasoning
  | "error";           // An error event (agent_error, denied tool, etc.)

/** The kinds that are conversation: what was asked and what was answered, not a tool's work. */
export const REPLY_KINDS: ReadonlySet<EpisodeKind> = new Set<EpisodeKind>(["user_turn", "assistant_turn"]);

/** A persisted episode in the memory store. */
export interface Episode {
  id: string;
  workspaceId: string;
  sessionId: string;
  kind: EpisodeKind;
  /** Tool name for tool_call episodes. */
  toolName?: string;
  /** One-line descriptor used for the warm-tier index and display. */
  summary: string;
  /** Full body — concatenates user intent + tool input + tool result + assistant reasoning. */
  content: string;
  /** File paths touched in this episode (for path-overlap ranking). */
  filePaths: string[];
  /** Rough token count of the content (content.length / 4). */
  tokenEstimate: number;
  /** Embedding vector (owned by store, lazy-loaded on recall). */
  embedding?: Float32Array;
  embeddingModel?: string;
  createdAt: number;
  createdBy: string;
  /** The home workstream of the session that wrote it (workstreams §6.4); absent before workstreams, or with none. */
  workstreamId?: string;
  /**
   * Facts about the episode (docs/secrets-and-memory-design.md §3), absent on
   * episodes from before them, and where the backend didn't say.
   * A shell call's exit code, where the backend reports one or prints it.
   */
  exitCode?: number;
  /** The directory a shell call ran in. */
  cwd?: string;
  /** How long a tool call took, tool start to result. */
  durationMs?: number;
  /** The backend and model that produced it. */
  backend?: string;
  model?: string;
  /** Whose turn it was: the owner's, another person's, the agent's own (background work), or an unattended run. */
  origin?: EpisodeOrigin;
}

export type EpisodeOrigin = "user" | "delegated" | "agent" | "dispatch";

/** Result of a recall query. */
export interface RecallHit {
  episode: Episode;
  score: number;
  /** It holds the query's text exactly (a quoted query, a command, an identifier): ranked first. */
  exact?: boolean;
  /** Sub-scores for debugging / future tuning. */
  components: {
    vector: number;
    fts: number;
    recency: number;
    pathOverlap: number;
    /** 1 for a reply (REPLY_KINDS), 0 for a tool call or an error. */
    reply: number;
  };
}

/** Query options for recall. */
export interface RecallQuery {
  query: string;
  workspaceId: string;
  /** Restrict to a single session (default: workspace-wide). */
  sessionId?: string;
  /** Exclude episodes from this session (typically the caller's own session). */
  excludeSessionId?: string;
  /** Max hits to return. Default 8. */
  limit?: number;
  /** Only include episodes touching these file paths. */
  filePaths?: string[];
  /** Only episodes from this tool. */
  toolName?: string;
  /** Exclude episodes newer than this (unix ms). */
  before?: number;
  /** Exclude episodes older than this (unix ms). */
  after?: number;
  /**
   * The workstreams the caller may read (workstreams §6.4: its home and its
   * references). Set: an episode another workstream wrote is left out;
   * one with none (from before workstreams) stays. Absent: no filter.
   */
  workstreams?: readonly string[];
  /** Only calls that failed (a non-zero exit code) and error episodes (§3 of secrets-and-memory-design.md). */
  onlyFailed?: boolean;
  /** Only episodes a backend produced (`claude`, `codex`, …). */
  backend?: string;
  /** Only episodes of turns of this origin. */
  origin?: EpisodeOrigin;
  /** Only shell calls run in this directory or below it. */
  cwd?: string;
}

/** File read cache entry — enables silent reuse across sessions in a workspace. */
export interface FileReadRecord {
  workspaceId: string;
  filePath: string;
  contentHash: string;
  mtimeMs?: number;
  readAt: number;
  episodeId: string;
}
