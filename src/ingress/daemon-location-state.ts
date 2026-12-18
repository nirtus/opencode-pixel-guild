import { normalizeLocationDirectory, toDaemonDirectoryPath } from "../state/world-reducer.ts";
import { mergeQuestGateFields, normalizeQuestGateFields, parseModelRef, type QuestGateSource, type SessionTokenTelemetry } from "../types/domain.ts";
import type { OpenCodeDaemonLocationPayload } from "./daemon-types.ts";
import {
  buildProviderNameMap, fetchOpenTuiSessionIds, mapDaemonSessionTokens, mergeDaemonPluginsAndMcps, normalizeDaemonModels,
  type RawDaemonMcpResponse, type RawDaemonModelItem, type RawDaemonPluginItem,
} from "./daemon-mcp-normalizer.ts";
import {
  evictIdleMessageHydrationCache,
  type LocationHydrationMode,
  runBoundedSessionHydrations,
  selectSessionsForHydration,
} from "./session-hydration-planner.ts";

export { evictIdleMessageHydrationCache };

const TEN_MINUTES_MS = 600_000;
const TUI_TAB_FRESHNESS_WINDOW_MS = 14_400_000;
const ONE_DAY_MS = 86_400_000;
const STATIC_CATALOG_TTL_MS = 300_000;

export interface CachedStaticCatalog {
  expiresAtMs: number;
  skills: Array<{ id: string; name?: string; description?: string }> | null;
  plugins: RawDaemonPluginItem[] | null;
  mcps: RawDaemonMcpResponse | null;
  agents: Array<{ id?: string; name?: string; color?: string; mode?: string; hidden?: boolean; disabled?: boolean; description?: string }> | null;
  rawModels: RawDaemonModelItem[] | null;
  rawDefaultModel: unknown;
  providerNames: Record<string, string> | null;
}

function encodeHeaderDir(dir: string): string {
  return /[^\x20-\x7E]/.test(dir) ? encodeURIComponent(dir) : dir;
}

interface RawDaemonSessionItem {
  id?: string; sessionId?: string; parentID?: string | null; parentId?: string | null;
  title?: string; agent?: string; agentClass?: string;
  model?: { id?: string; providerID?: string; variant?: string } | string; modelID?: string; modelId?: string;
  cost?: number; outcome?: "succeeded" | "failed" | "interrupted";
  tokens?: SessionTokenTelemetry & { input?: number; output?: number; cache?: { read?: number; write?: number } };
  skills?: string[]; time?: { created?: number; updated?: number; viewed?: number; archived?: number; idle?: number; busy?: number };
  location?: { directory?: string }; compactedAtMs?: number | null; archived?: boolean;
}

function resolveSessionActivityMs(s: RawDaemonSessionItem): number | undefined {
  const candidates = [s.time?.updated, s.time?.idle, s.time?.busy, s.time?.viewed, s.time?.created].filter(
    (t): t is number => typeof t === "number" && t > 0,
  );
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

function isUnviewedRootSession(s: RawDaemonSessionItem, activeIdSet: Set<string>, nowMs = Date.now(), compactedAtMs?: number | null): boolean {
  const sid = s.sessionId ?? s.id;
  if (!sid || s.parentId || s.parentID || s.archived || s.time?.archived || activeIdSet.has(sid)) return false;
  const idleMs = s.time?.idle;
  const viewedMs = s.time?.viewed;
  if (typeof compactedAtMs === "number" && compactedAtMs > 0 && typeof idleMs === "number" && compactedAtMs >= idleMs - 15_000) return false;
  return typeof idleMs === "number" && idleMs > 0 && nowMs - idleMs <= ONE_DAY_MS && (typeof viewedMs !== "number" || viewedMs < idleMs);
}

interface RawDaemonGateItem {
  id?: string; gateId?: string; sessionID?: string; sessionId?: string;
  action?: string; resources?: string[]; message?: string; title?: string; reason?: string;
  fields?: Array<{ key?: string; title?: string; description?: string; label?: string }>;
}

export async function fetchDaemonLocationState(
  rootUrl: string,
  _headers: Record<string, string>,
  fetchJson: <T>(path: string, extraHeaders?: Record<string, string>) => Promise<T | null>,
  directory: string,
  options?: { hydrationMode?: LocationHydrationMode; signal?: AbortSignal; catalogCache?: Map<string, CachedStaticCatalog> },
): Promise<OpenCodeDaemonLocationPayload> {
  const hydrationMode: LocationHydrationMode = options?.hydrationMode ?? "full";
  const daemonDir = toDaemonDirectoryPath(directory);
  const locHeaders = { "x-opencode-directory": encodeHeaderDir(daemonDir) };
  const query = `?location[directory]=${encodeURIComponent(daemonDir)}`;
  const sessionQuery = `?directory=${encodeURIComponent(daemonDir)}&location[directory]=${encodeURIComponent(daemonDir)}`;
  const normTargetDir = normalizeLocationDirectory(directory);
  const cacheKey = `${rootUrl}::${normTargetDir}`;
  const cacheNowMs = Date.now();
  const cachedCatalog = options?.catalogCache?.get(cacheKey);
  const isWorktreeOrRoot = Boolean(rootUrl) && (normTargetDir === "/" || /^\/[a-z]$/i.test(normTargetDir));
  const hasValidCache = Boolean(isWorktreeOrRoot || (cachedCatalog && cachedCatalog.expiresAtMs > cacheNowMs && rootUrl));

  if (isWorktreeOrRoot) {
    const rawSessionsQuick = await fetchJson<RawDaemonSessionItem[]>(`/api/session${sessionQuery}&limit=100`, locHeaders);
    const matchingQuick = (Array.isArray(rawSessionsQuick) ? rawSessionsQuick : []).filter(
      (s) => normalizeLocationDirectory(s.location?.directory ?? directory) === normTargetDir,
    );
    if (matchingQuick.length === 0) {
      return { skills: [], plugins: [], agents: [], models: [], activeSessionIds: [], sessions: [], pendingPermissions: [], pendingQuestions: [] };
    }
  }

  const [fetchedSkills, fetchedPlugins, fetchedMcps, fetchedAgents, fetchedRawModels, fetchedDefaultModel, fetchedProviders, rawSessions, activeSessions, permissions, forms, questions, openTuiSessionIds] =
    await Promise.all([
      hasValidCache ? Promise.resolve(cachedCatalog?.skills ?? null) : fetchJson<Array<{ id: string; name?: string; description?: string }>>(`/api/skill${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.plugins ?? null) : fetchJson<RawDaemonPluginItem[]>(`/api/plugin${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.mcps ?? null) : fetchJson<RawDaemonMcpResponse>(`/api/mcp${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.agents ?? null) : fetchJson<Array<{ id?: string; name?: string; color?: string; mode?: string; hidden?: boolean; disabled?: boolean; description?: string }>>(`/api/agent${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.rawModels ?? null) : fetchJson<RawDaemonModelItem[]>(`/api/model${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.rawDefaultModel ?? null) : fetchJson<unknown>(`/api/model/default${query}`, locHeaders),
      hasValidCache ? Promise.resolve(cachedCatalog?.providerNames ?? null) : fetchJson<unknown>(`/api/provider${query}`, locHeaders).then(buildProviderNameMap),
      fetchJson<RawDaemonSessionItem[]>(`/api/session${sessionQuery}&limit=200`, locHeaders),
      fetchJson<Array<string | { id?: string; sessionId?: string }> | Record<string, { type?: string; status?: string }>>(`/api/session/active${query}`, locHeaders),
      isWorktreeOrRoot ? Promise.resolve(null) : fetchJson<RawDaemonGateItem[]>(`/api/permission/request${query}`, locHeaders),
      isWorktreeOrRoot ? Promise.resolve(null) : fetchJson<RawDaemonGateItem[]>(`/api/form${query}`, locHeaders),
      isWorktreeOrRoot ? Promise.resolve(null) : fetchJson<RawDaemonGateItem[]>(`/api/question${query}`, locHeaders),
      fetchOpenTuiSessionIds(fetchJson, daemonDir, rootUrl),
    ]);
  const rawRootSessions =
    Array.isArray(rawSessions) && rawSessions.length >= 100
      ? await fetchJson<RawDaemonSessionItem[]>(`/api/session${sessionQuery}&parentID=null&limit=100`, locHeaders)
      : null;

  const skills = fetchedSkills ?? cachedCatalog?.skills ?? null;
  const plugins = fetchedPlugins ?? cachedCatalog?.plugins ?? null;
  const mcps = fetchedMcps ?? cachedCatalog?.mcps ?? null;
  const agents = fetchedAgents ?? cachedCatalog?.agents ?? null;
  const rawModels = fetchedRawModels ?? cachedCatalog?.rawModels ?? null;
  const rawDefaultModel = fetchedDefaultModel ?? cachedCatalog?.rawDefaultModel ?? null;
  const providerNames = fetchedProviders ?? cachedCatalog?.providerNames ?? null;

  if (!hasValidCache && rootUrl && options?.catalogCache && (skills || plugins || mcps || agents || rawModels || rawDefaultModel)) {
    options.catalogCache.set(cacheKey, { expiresAtMs: cacheNowMs + STATIC_CATALOG_TTL_MS, skills, plugins, mcps, agents, rawModels, rawDefaultModel, providerNames });
  }

  const { models, modelLimitByKey } = normalizeDaemonModels(rawModels, providerNames ?? undefined);
  const defaultModelId = parseModelRef(rawDefaultModel)?.fullSpec;
  const mergedPlugins = mergeDaemonPluginsAndMcps(mcps, plugins);

  const fallbackGlobalSessions =
    !Array.isArray(rawSessions) && !Array.isArray(rawRootSessions)
      ? await fetchJson<RawDaemonSessionItem[]>("/api/session?limit=100")
      : null;
  const mergedRawSessionsMap = new Map<string, RawDaemonSessionItem>();
  for (const s of [
    ...(Array.isArray(rawSessions) ? rawSessions : []),
    ...(Array.isArray(rawRootSessions) ? rawRootSessions : []),
    ...(Array.isArray(fallbackGlobalSessions) ? fallbackGlobalSessions : []),
  ]) {
    const sid = s?.sessionId ?? s?.id;
    if (sid && !mergedRawSessionsMap.has(sid)) {
      mergedRawSessionsMap.set(sid, s);
    }
  }
  const filteredRawSessions = [...mergedRawSessionsMap.values()].filter(
    (s) =>
      normalizeLocationDirectory(
        s.location?.directory ?? (s as { directory?: string }).directory ?? directory,
      ).toLowerCase() === normTargetDir.toLowerCase(),
  );
  const locationSessionIdSet = new Set<string>(
    filteredRawSessions.map((s) => s.sessionId ?? s.id).filter((id): id is string => Boolean(id)),
  );

  const rawActiveIds: string[] = [];
  if (Array.isArray(activeSessions)) {
    for (const entry of activeSessions) {
      if (typeof entry === "string") rawActiveIds.push(entry);
      else if (entry && typeof (entry.sessionId ?? entry.id) === "string") rawActiveIds.push((entry.sessionId ?? entry.id)!);
    }
  } else if (activeSessions && typeof activeSessions === "object") {
    for (const [sessionId, info] of Object.entries(activeSessions)) {
      if (info && (info.type === "running" || info.status === "running" || info.type === "busy" || info.status === "busy")) {
        rawActiveIds.push(sessionId);
      }
    }
  }

  const RECENT_BUSY_HEARTBEAT_MS = 20_000;
  const activeSessionIds = rawActiveIds.filter((id) => locationSessionIdSet.has(id));
  const activeIdSet = new Set<string>(activeSessionIds);
  const isParentFinished = (pid: string | null): boolean => {
    if (!pid || activeIdSet.has(pid)) return false;
    const p = mergedRawSessionsMap.get(pid);
    if (!p) return true;
    if (p.archived || p.time?.archived) return true;
    const pBusy = p.time?.busy ?? 0;
    const pIdle = p.time?.idle ?? 0;
    const pUpdated = resolveSessionActivityMs(p) ?? 0;
    if (pIdle > 0 && pIdle >= pBusy) return true;
    return cacheNowMs - Math.max(pBusy, pUpdated) >= RECENT_BUSY_HEARTBEAT_MS;
  };
  for (const s of filteredRawSessions) {
    const sid = s.sessionId ?? s.id;
    const pid = s.parentId ?? s.parentID ?? null;
    const busyTs = s.time?.busy ?? 0;
    const idleTs = s.time?.idle ?? 0;
    const updatedTs = resolveSessionActivityMs(s) ?? 0;
    if (
      sid &&
      !isParentFinished(pid) &&
      !s.archived &&
      !s.time?.archived &&
      !s.outcome &&
      busyTs > idleTs &&
      cacheNowMs - Math.max(busyTs, updatedTs) < RECENT_BUSY_HEARTBEAT_MS &&
      !activeIdSet.has(sid)
    ) {
      activeIdSet.add(sid);
      activeSessionIds.push(sid);
    }
  }
  for (const s of filteredRawSessions) {
    const sid = s.sessionId ?? s.id;
    const pid = s.parentId ?? s.parentID ?? null;
    if (sid && pid && activeIdSet.has(sid) && !activeIdSet.has(pid)) {
      activeIdSet.add(pid);
      activeSessionIds.push(pid);
    }
  }

  const rawPermList = Array.isArray(permissions) ? permissions : Array.isArray((permissions as any)?.data) ? (permissions as any).data : [];
  const pendingPermissions = (rawPermList as RawDaemonGateItem[])
    .map((p) => ({
      gateId: p.gateId ?? p.id ?? "",
      sessionId: p.sessionId ?? p.sessionID ?? "",
      title: p.title ?? (p.action ? `Permission: ${p.action}` : "Permission Request"),
      reason: p.reason ?? p.message ?? (Array.isArray(p.resources) ? p.resources.join(", ") : ""),
      source: "permission" as const,
      action: p.action,
      resources: p.resources,
    }))
    .filter((p) => Boolean(p.gateId && p.sessionId));

  const rawFormItems = Array.isArray(forms) ? forms : Array.isArray((forms as any)?.data) ? (forms as any).data : [];
  const rawQuestionItems = Array.isArray(questions) ? questions : Array.isArray((questions as any)?.data) ? (questions as any).data : [];
  const rawFormList = [...rawFormItems, ...rawQuestionItems];
  const pendingQuestions = (rawFormList as RawDaemonGateItem[])
    .map((q) => {
      const fields = normalizeQuestGateFields((q as any).fields ?? (q as any).questions);
      const joinedQ = fields.map((f) => f.question.trim()).filter(Boolean).join("\n\n");
      return {
        gateId: q.gateId ?? q.id ?? (q as any).tool?.callID ?? "",
        sessionId: q.sessionId ?? q.sessionID ?? "",
        title: q.title ?? fields[0]?.header ?? "Question Prompt",
        reason:
          q.reason ??
          (Array.isArray(q.fields)
            ? q.fields.map((fld) => fld.title ?? fld.description ?? fld.label ?? fld.key ?? "").filter(Boolean).join("; ")
            : joinedQ),
        source: ((q as any).source ?? "form") as QuestGateSource,
        fields,
      };
    })
    .filter((q) => Boolean(q.gateId && q.sessionId));

  const pendingGateSessionIds = new Set<string>([
    ...pendingPermissions.map((p) => p.sessionId),
    ...pendingQuestions.map((q) => q.sessionId),
  ]);

  const sortedRootSessions = filteredRawSessions
    .filter((s) => !(s.parentId ?? s.parentID))
    .sort((a, b) => (resolveSessionActivityMs(b) ?? 0) - (resolveSessionActivityMs(a) ?? 0));

  const mostRecentRootSessionId = sortedRootSessions[0]?.sessionId ?? sortedRootSessions[0]?.id ?? null;
  const isTuiTabFreshForLocation =
    Boolean(mostRecentRootSessionId && openTuiSessionIds.has(mostRecentRootSessionId)) ||
    sortedRootSessions.some((rs) => {
      const rsid = rs.sessionId ?? rs.id;
      if (!rsid || !openTuiSessionIds.has(rsid)) return false;
      const actMs = resolveSessionActivityMs(rs) ?? 0;
      const viewedMs = rs.time?.viewed ?? 0;
      return cacheNowMs - Math.max(actMs, viewedMs) <= TUI_TAB_FRESHNESS_WINDOW_MS;
    });
  const effectiveOpenTuiSessionIds = isTuiTabFreshForLocation
    ? new Set<string>(
        [...openTuiSessionIds].filter((sid) => {
          if (sid === mostRecentRootSessionId) return true;
          const item = mergedRawSessionsMap.get(sid);
          if (!item) return false;
          const actMs = resolveSessionActivityMs(item) ?? 0;
          const viewedMs = item.time?.viewed ?? 0;
          return cacheNowMs - Math.max(actMs, viewedMs) <= ONE_DAY_MS;
        }),
      )
    : new Set<string>();
  const hydrateSessionIds = selectSessionsForHydration({
    mode: hydrationMode,
    isWorktreeOrRoot,
    sortedRootSessions,
    filteredRawSessions,
    activeIdSet,
    pendingGateSessionIds,
    openTuiSessionIds: effectiveOpenTuiSessionIds,
    cacheNowMs,
    recentChildWindowMs: TEN_MINUTES_MS,
    getId: (s) => s.sessionId ?? s.id,
    getParentId: (s) => s.parentId ?? s.parentID ?? null,
    isArchived: (s) => Boolean(s.archived || s.time?.archived),
    hasOutcome: (s) => Boolean(s.outcome),
    isParentFinished,
    isUnviewedRoot: (s) => isUnviewedRootSession(s, activeIdSet),
    getActivityMs: resolveSessionActivityMs,
  });

  const messageHydrationBySession = await runBoundedSessionHydrations({
    sessionIds: hydrateSessionIds,
    rootUrl,
    mode: hydrationMode,
    activeIdSet,
    pendingGateSessionIds,
    getUpdatedAtMs: (sid) => {
      const item = mergedRawSessionsMap.get(sid);
      return item ? resolveSessionActivityMs(item) ?? 1 : 1;
    },
    fetchJson,
    query,
    locHeaders,
    signal: options?.signal,
  });

  const nowMs = Date.now();
  const sessions: NonNullable<OpenCodeDaemonLocationPayload["sessions"]> = [];
  for (const s of filteredRawSessions) {
    const sessionId = s.sessionId ?? s.id;
    if (!sessionId) continue;

    const msgHydration = messageHydrationBySession.get(sessionId);
    const compactedAtMs = s.compactedAtMs ?? msgHydration?.compactedAtMs ?? null;
    const updatedAtMs = resolveSessionActivityMs(s);
    const idleAtMs = typeof s.time?.idle === "number" ? s.time.idle : null;
    const rawViewedAtMs = typeof s.time?.viewed === "number" ? s.time.viewed : null;
    const isCompactionIdle = typeof compactedAtMs === "number" && compactedAtMs > 0 && typeof idleAtMs === "number" && compactedAtMs >= idleAtMs - 15_000;
    const viewedAtMs = isCompactionIdle ? Math.max(rawViewedAtMs ?? 0, idleAtMs ?? 0, updatedAtMs ?? 0) : rawViewedAtMs;
    const hasUnviewedResult = isUnviewedRootSession(s, activeIdSet, nowMs, compactedAtMs);
    const isRecentlyActive =
      (typeof updatedAtMs === "number" && nowMs - updatedAtMs <= TEN_MINUTES_MS) ||
      (typeof viewedAtMs === "number" && nowMs - viewedAtMs <= TEN_MINUTES_MS);
    const isArchived = Boolean(s.archived || s.time?.archived);
    const parentIdForSession = s.parentId ?? s.parentID ?? null;
    if (msgHydration?.activeTool && !isArchived && !isParentFinished(parentIdForSession) && !activeIdSet.has(sessionId)) {
      activeIdSet.add(sessionId);
      activeSessionIds.push(sessionId);
      if (parentIdForSession && !activeIdSet.has(parentIdForSession)) {
        activeIdSet.add(parentIdForSession);
        activeSessionIds.push(parentIdForSession);
      }
    }
    const existingFormGate = pendingQuestions.find((q) => q.sessionId === sessionId);
    if (existingFormGate && msgHydration?.pendingQuestion) {
      existingFormGate.fields = mergeQuestGateFields(existingFormGate.fields, msgHydration.pendingQuestion.fields);
      if ((!existingFormGate.reason || existingFormGate.reason === existingFormGate.title) && msgHydration.pendingQuestion.reason) {
        existingFormGate.reason = msgHydration.pendingQuestion.reason;
      }
    } else if (msgHydration?.pendingQuestion && !existingFormGate && !isArchived) {
      pendingQuestions.push({
        gateId: msgHydration.pendingQuestion.gateId, sessionId,
        title: msgHydration.pendingQuestion.title, reason: msgHydration.pendingQuestion.reason,
        source: msgHydration.pendingQuestion.source ?? "form",
        fields: normalizeQuestGateFields(msgHydration.pendingQuestion.fields),
      });
      pendingGateSessionIds.add(sessionId);
    }
    const sessionSkills = Array.isArray(s.skills) ? [...s.skills] : msgHydration?.skills;

    const parsedRawModel = parseModelRef(s.model, s as Record<string, unknown>);
    const hasSessionModel = Boolean(parsedRawModel && parsedRawModel.modelId !== "default" && parsedRawModel.modelId !== "unknown-model");
    const modelId = hasSessionModel ? parsedRawModel!.modelId : (msgHydration?.latestModelId ?? parsedRawModel?.modelId ?? "unknown-model");
    const rawVariant = hasSessionModel ? (parsedRawModel!.variant ?? null) : (msgHydration?.latestModelId ? (msgHydration.latestModelVariant ?? null) : (parsedRawModel?.variant ?? null));
    const modelVariant = rawVariant && rawVariant.toLowerCase() === "default" ? null : rawVariant;
    const shortModelId = modelId.split("/").pop() ?? modelId;
    const catalogLimit = modelLimitByKey.get(modelId.toLowerCase()) ?? modelLimitByKey.get(shortModelId.toLowerCase());
    const mappedTokens = mapDaemonSessionTokens(s, shortModelId, catalogLimit, msgHydration?.latestContextTokens);
    const isChild = Boolean(s.parentId ?? s.parentID);
    const isOpenInTui = !isArchived && effectiveOpenTuiSessionIds.has(sessionId);
    const isOpenInOpenCode = isChild
      ? activeIdSet.has(sessionId) || pendingGateSessionIds.has(sessionId)
      : isOpenInTui || activeIdSet.has(sessionId) || pendingGateSessionIds.has(sessionId) || hasUnviewedResult || isRecentlyActive;

    sessions.push({
      sessionId, parentId: s.parentId ?? s.parentID ?? null, title: s.title,
      agentClass: (s.agentClass ?? s.agent)?.trim() || msgHydration?.latestAgentClass, modelId, modelVariant,
      tokens: mappedTokens, skills: sessionSkills, ...(msgHydration !== undefined ? { activeTool: msgHydration.activeTool ?? null } : {}),
      recentTools: msgHydration?.recentTools, compactedAtMs, archived: isArchived,
      updatedAtMs, idleAtMs, viewedAtMs, turnOutcome: s.outcome ?? null, hasUnviewedResult,
      isOpenInOpenCode: isArchived ? false : isOpenInOpenCode,
      lastAssistantText: msgHydration?.lastAssistantText, lastUserPromptText: msgHydration?.lastUserPromptText,
      messages: msgHydration?.messages,
    } as any);
  }

  const normalizedSkills = (Array.isArray(skills) ? skills : [])
    .map((s) => { const id = (s?.id || s?.name || "").trim(); return id ? { id, name: s?.name ?? id, description: s?.description } : null; })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const normalizedAgents = (Array.isArray(agents) ? agents : [])
    .map((a) => { const id = (a?.id || a?.name || "").trim(); return id ? { id, name: a?.name ?? id, color: a?.color, mode: a?.mode, hidden: a?.hidden, disabled: a?.disabled, description: a?.description } : null; })
    .filter((a): a is NonNullable<typeof a> => Boolean(a));
  return {
    skills: normalizedSkills, plugins: mergedPlugins, agents: normalizedAgents, models, ...(defaultModelId ? { defaultModelId } : {}), activeSessionIds,
    sessions: Array.isArray(rawSessions) || Array.isArray(rawRootSessions) ? sessions : sessions.length > 0 ? sessions : undefined,
    pendingPermissions, pendingQuestions,
  };
}
