// Select and aggregate authorized Ramulus history using narrow SQLite rows. Full transcripts, previews,
// usage totals and diff payloads are only hydrated for the selected page.
import type { HistoryFacets, HistoryHasFlag, HistorySortBy, Project, Workspace } from "@ramulus/core";
import { resolveTimeBucketRange } from "@ramulus/core";
import type { Db } from "../../storage/db.ts";
import type { HistoryListParams } from "./service.ts";

type PageRow = { key: string; id: string; rank: number; updated: number };

type Counts = {
  total: number;
  allTime: number;
  day: number;
  yesterday: number;
  week: number;
  month: number;
  older: number;
  active: number;
  archivedCount: number;
  workspaceCount: number;
  projectCount: number;
  executorCount: number;
};

type Group = Counts & { dayEdge: number | null; weekEdge: number | null; monthEdge: number | null } & {
  workspace: string;
  project: string;
  executor: string;
};

// Keep an 8-entry LRU of small numeric facet results per database so switching tabs/filters stays warm.
// Any DB write, time-window transition or clock rewind invalidates the matching entry via its key/bounds.
interface FacetCacheEntry {
  since: number;
  until: number;
  groups: Group[];
}
const MAX_FACET_CACHE_ENTRIES = 8;
const facetCache = new WeakMap<Db, Map<string, FacetCacheEntry>>();

type Scope = {
  agentScope?: { own: string; root: string; workspaces: string[] };
  workspaceIds?: string[];
};

const agentFlags: Record<HistoryHasFlag, string> = {
  diff: "a.has_diff = 1",
  error: "(a.has_error = 1 OR a.state = 'failed')",
  fork: "json_extract(a.data, '$.forkOf') IS NOT NULL",
  attachment: "EXISTS (SELECT 1 FROM attachments x WHERE x.agent_id = a.id)",
  schedule: "EXISTS (SELECT 1 FROM work_runs x WHERE x.agent_id = a.id AND x.schedule_id IS NOT NULL)",
  plan: "EXISTS (SELECT 1 FROM items x WHERE x.agent_id = a.id AND x.kind = 'plan')",
  tool: "EXISTS (SELECT 1 FROM items x WHERE x.agent_id = a.id AND x.kind = 'tool_call')",
  report: "EXISTS (SELECT 1 FROM items x WHERE x.agent_id = a.id AND x.kind = 'agent_report')",
};

export function selectHistoryPage(input: {
  db: Db;
  hostId: string;
  hostName: string;
  workspaces: Workspace[];
  projects: Project[];
  scope: Scope;
  params: HistoryListParams;
  now: number;
  after: number | null;
  before: number | null;
  sort: HistorySortBy;
  limit: number;
  cursor: { sortVal: number; updatedAt: number; key: string } | null;
  executorLabel: (id: string) => string;
}) {
  const { db, scope, params, sort, limit, cursor } = input;
  const vars: Record<string, string | number | null> = { after: input.after, before: input.before };
  const wsById = new Map(input.workspaces.map((ws) => [ws.id, ws]));
  const projectById = new Map(input.projects.map((p) => [p.id, p]));
  const inSet = (name: string, column: string, ids: string[]) => {
    vars[name] = JSON.stringify(ids);
    return `${column} IN (SELECT value FROM json_each(@${name}))`;
  };
  const agentWhere: string[] = ["1"];
  if (scope.agentScope) {
    vars.own = scope.agentScope.own;
    vars.root = scope.agentScope.root;
    // Same visibility as AgentAccessService.agentVisible: own identity, root family, or a visible workspace.
    agentWhere.push(`(a.id IN (@own,@root) OR ${inSet("agentWorkspaces", "a.workspace_id", scope.agentScope.workspaces)}
      OR json_extract(a.data, '$.coordinationId') = @root OR json_extract(a.data, '$.parentId') = @root OR json_extract(a.data, '$.spawnedByAgentId') = @root)`);
  }
  if (scope.workspaceIds) agentWhere.push(inSet("allowedWs", "a.workspace_id", scope.workspaceIds));
  for (const flag of params.has ?? []) {
    agentWhere.push(agentFlags[flag]);
  }
  if (params.state) {
    vars.state = params.state.toLowerCase();
    agentWhere.push("lower(a.state) = @state");
  }
  if (params.branch) {
    const needle = params.branch.toLowerCase();
    agentWhere.push(
      inSet(
        "branchWs",
        "a.workspace_id",
        input.workspaces.filter((w) => (w.branch ?? "").toLowerCase().includes(needle)).map((w) => w.id),
      ),
    );
  }

  const conditions = {
    time: [input.after === null ? "1" : "updated >= @after", input.before === null ? "1" : "updated <= @before"].join(
      " AND ",
    ),
    lifecycle: params.lifecycle === "active" ? "archived = 0" : params.lifecycle === "archived" ? "archived = 1" : "1",
    executor: params.executor ? "instr(lower(executor), @executor) > 0" : "1",
    workspace: "1",
    project: "1",
  };
  vars.executor = params.executor?.toLowerCase() ?? null;
  if (params.workspaceId) {
    const needle = params.workspaceId.toLowerCase();
    conditions.workspace = inSet(
      "workspaceFilter",
      "workspace",
      input.workspaces
        .filter((w) => w.id === params.workspaceId || w.name.toLowerCase().includes(needle))
        .map((w) => w.id),
    );
  }
  if (params.projectId) {
    const needle = params.projectId.toLowerCase();
    conditions.project = inSet(
      "projectFilter",
      "project",
      input.projects.filter((p) => p.id === params.projectId || p.name.toLowerCase().includes(needle)).map((p) => p.id),
    );
  }
  const where = (omit?: keyof typeof conditions) =>
    Object.entries(conditions)
      .filter(([key]) => key !== omit)
      .map(([, expr]) => expr)
      .join(" AND ");
  const agentRank =
    sort === "turns"
      ? "a.turn_count"
      : sort === "created"
        ? "a.created_at"
        : sort === "cost"
          ? `COALESCE((SELECT CASE WHEN count(*) = 0 THEN json_extract(a.data, '$.lastContextUsage.costUsd') ELSE sum(u.cost_usd) END FROM turn_usage u WHERE u.agent_id = a.id), -1)`
          : "a.updated_at";
  const source = `(SELECT a.id, a.rowid AS seq, 'ramulus:' || a.id AS key, a.workspace_id AS workspace,
         w.project_id AS project, a.executor, a.archived, a.updated_at AS updated, ${agentRank} AS rank
   FROM agents a JOIN workspaces w ON w.id = a.workspace_id WHERE ${agentWhere.join(" AND ")})`;
  const count = (name: string, expr: string) => `COUNT(*) FILTER (WHERE ${expr}) AS ${name}`;
  const timeBucket = (bucket: "day" | "yesterday" | "week" | "month" | "older") => {
    const r = resolveTimeBucketRange(bucket, input.now, params.tzOffsetMin ?? 0);
    const parts = [where("time")];
    if (r.afterMs !== null) {
      vars[`${bucket}Start`] = r.afterMs;
      parts.push(`updated >= @${bucket}Start`);
    }
    if (r.beforeMs !== null) {
      vars[`${bucket}End`] = r.beforeMs;
      parts.push(`updated <= @${bucket}End`);
    }
    return count(bucket, parts.join(" AND "));
  };
  const sums = [
    count("total", where()),
    count("allTime", where("time")),
    ...(["day", "yesterday", "week", "month", "older"] as const).map(timeBucket),
    count("active", `${where("lifecycle")} AND archived = 0`),
    count("archivedCount", `${where("lifecycle")} AND archived = 1`),
  ];
  const byProject = new Map<string, HistoryFacets["byProject"][number]>();
  const byWorkspace = new Map<string, HistoryFacets["byWorkspace"][number]>();
  const byExecutor = new Map<string, HistoryFacets["byExecutor"][number]>();
  const facets: HistoryFacets = {
    total: 0,
    byTime: { all: 0, day: 0, yesterday: 0, week: 0, month: 0, older: 0 },
    byLifecycle: { active: 0, archived: 0 },
    byProject: [],
    byWorkspace: [],
    byExecutor: [],
    byHost: [],
  };
  const counts = [
    ...sums,
    count("workspaceCount", where("workspace")),
    count("projectCount", where("project")),
    count("executorCount", where("executor")),
  ];
  const usesItemOrAuxTables = (params.has?.length ?? 0) > 0;
  const rev = usesItemOrAuxTables
    ? db
        .stmt<[], { changes: number; version: number }>(
          "SELECT total_changes() AS changes, data_version AS version FROM pragma_data_version",
        )
        .get()
    : {
        changes: db.historyRevision(),
        version:
          db.stmt<[], { version: number }>("SELECT data_version AS version FROM pragma_data_version").get()?.version ??
          0,
      };
  // Exclude the cursor, page size and derived rolling time bounds from the cache key.
  const key = JSON.stringify([
    rev?.changes,
    rev?.version,
    scope,
    params.bucket,
    params.afterMs,
    params.beforeMs,
    params.projectId,
    params.workspaceId,
    params.branch,
    params.executor,
    params.lifecycle,
    params.state,
    params.has,
    params.tzOffsetMin,
    vars.projectFilter,
    vars.workspaceFilter,
  ]);
  const dbFacetMap = rev && !db.inTransaction ? facetCache.get(db) : undefined;
  const hit = dbFacetMap?.get(key);
  if (dbFacetMap && hit && hit.since <= input.now && input.now < hit.until) {
    // Refresh LRU order on hit.
    dbFacetMap.delete(key);
    dbFacetMap.set(key, hit);
  }
  function* readGroups() {
    const retained: Group[] = [];
    const day = 86400000;
    const tomorrow =
      (resolveTimeBucketRange("yesterday", input.now, params.tzOffsetMin ?? 0).beforeMs ?? input.now) + day + 1;
    let until = Math.min(tomorrow, input.now + 30_000);
    const groups = db
      .stmt<[typeof vars], Group>(`SELECT workspace, project, executor,
      MIN(updated) FILTER (WHERE updated >= @dayStart) AS dayEdge,
      MIN(updated) FILTER (WHERE updated >= @weekStart) AS weekEdge,
      MIN(updated) FILTER (WHERE updated >= @monthStart) AS monthEdge,
      MIN(CASE WHEN ${where("workspace")} THEN seq END) AS firstSeq,
      ${counts.join(",")} FROM ${source} GROUP BY workspace, project, executor ORDER BY firstSeq`)
      .iterate(vars);
    for (const group of groups) {
      if (group.dayEdge !== null) until = Math.min(until, group.dayEdge + day + 1);
      if (group.weekEdge !== null) until = Math.min(until, group.weekEdge + 7 * day + 1);
      if (group.monthEdge !== null) until = Math.min(until, group.monthEdge + 30 * day + 1);
      if (retained.length <= 256) retained.push(group);
      yield group;
    }
    if (rev && !db.inTransaction && retained.length <= 256 && key.length <= 16384) {
      let map = facetCache.get(db);
      if (!map) {
        map = new Map();
        facetCache.set(db, map);
      }
      map.delete(key);
      map.set(key, { since: input.now, until, groups: retained });
      while (map.size > MAX_FACET_CACHE_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
  }
  const grouped = hit && hit.since <= input.now && input.now < hit.until ? hit.groups : readGroups();
  for (const g of grouped) {
    facets.total += g.total;
    facets.byTime.all += g.allTime;
    for (const k of ["day", "yesterday", "week", "month", "older"] as const) facets.byTime[k] += g[k];
    facets.byLifecycle.active += g.active;
    facets.byLifecycle.archived += g.archivedCount;
    if (g.projectCount) {
      const entry = byProject.get(g.project) ?? {
        id: g.project,
        label: projectById.get(g.project)?.name ?? g.project,
        count: 0,
      };
      entry.count += g.projectCount;
      byProject.set(g.project, entry);
    }
    const ws = wsById.get(g.workspace);
    if (ws && g.workspaceCount) {
      const entry = byWorkspace.get(ws.id) ?? {
        id: ws.id,
        label: ws.name,
        sub: ws.branch,
        extra: ws.projectId,
        count: 0,
      };
      entry.count += g.workspaceCount;
      byWorkspace.set(ws.id, entry);
    }
    if (g.executorCount) {
      const entry = byExecutor.get(g.executor) ?? {
        id: g.executor,
        label: input.executorLabel(g.executor),
        count: 0,
      };
      entry.count += g.executorCount;
      byExecutor.set(g.executor, entry);
    }
  }
  const sortFacets = (a: { label: string; count: number }, b: { label: string; count: number }) =>
    b.count - a.count || a.label.localeCompare(b.label);
  facets.byProject = [...byProject.values()].sort(sortFacets);
  facets.byWorkspace = [...byWorkspace.values()].sort(sortFacets);
  facets.byExecutor = [...byExecutor.values()].sort(sortFacets);
  facets.byHost.push({ id: input.hostId, label: input.hostName, count: facets.total });
  vars.sortCursor = cursor?.sortVal ?? null;
  vars.timeCursor = cursor?.updatedAt ?? null;
  // SQLite orders the numeric tuple. Only ties need JS collation to match the federated SDK's localeCompare.
  const rows = db
    .stmt<[typeof vars], PageRow>(`SELECT id, key, rank, updated FROM ${source} WHERE ${where()}
  ${cursor ? (sort === "updated" ? "AND updated <= @timeCursor" : "AND (rank, updated) <= (@sortCursor, @timeCursor)") : ""}
  ORDER BY ${sort === "updated" ? "updated DESC" : "rank DESC, updated DESC"}`)
    .iterate(vars);
  const page: PageRow[] = [];
  let tie: PageRow[] = [];
  for (const row of rows) {
    if (
      cursor &&
      row.rank === cursor.sortVal &&
      row.updated === cursor.updatedAt &&
      row.key.localeCompare(cursor.key) >= 0
    )
      continue;
    const first = tie[0];
    if (first && (row.rank !== first.rank || row.updated !== first.updated)) {
      page.push(...tie);
      tie = [];
      if (page.length > limit) break;
    }
    const cap = limit + 1 - page.length;
    const last = tie.at(-1);
    if (last && row.key.localeCompare(last.key) <= 0) {
      if (tie.length < cap) tie.push(row);
      continue;
    }
    // Keep only the requested prefix of equal-rank rows in the SDK's locale order.
    let at = 0;
    let end = tie.length;
    while (at < end) {
      const mid = Math.floor((at + end) / 2);
      const other = tie[mid];
      if (other && row.key.localeCompare(other.key) > 0) end = mid;
      else at = mid + 1;
    }
    if (at < cap) {
      tie.splice(at, 0, row);
      if (tie.length > cap) tie.pop();
    }
  }
  page.push(...tie);
  return { facets, page: page.slice(0, limit), hasMore: page.length > limit };
}
