import type { CharacterSheetViewModel } from "../hud/spectator-hud.ts";
import { normalizeModelVariant, type CharacterState, type GuildCommandRequest } from "../types/domain.ts";
import { escapeHtml } from "./ledger-panel-reconciler.ts";

const draftAgentModeBySession = new Map<string, string>();
const draftModelIdBySession = new Map<string, string>();
const draftModelVariantBySession = new Map<string, string | null>();
const inFlightAgentBySession = new Map<string, number>();
const inFlightModelBySession = new Map<string, number>();
const latestCtxBySession = new Map<
  string,
  { sheet: CharacterSheetViewModel; rawChar: CharacterState; deps: TargetControlsDeps }
>();

const bumpInFlight = (map: Map<string, number>, sid: string, delta: number) => {
  const next = Math.max(0, (map.get(sid) ?? 0) + delta);
  if (next === 0) map.delete(sid);
  else map.set(sid, next);
};
const isAgentInFlight = (sid: string) => (inFlightAgentBySession.get(sid) ?? 0) > 0;
const isModelInFlight = (sid: string) => (inFlightModelBySession.get(sid) ?? 0) > 0;

export interface TargetControlsDeps {
  formatCompactModeLabel: (id: string) => string;
  dispatchCommand: (cmd: GuildCommandRequest, onStateChanged: () => void) => Promise<boolean>;
  getLastDispatchError: () => string | null;
  setFeedback: (msg: string, isError: boolean) => void;
  onStateChanged: () => void;
}

export function pruneTargetControlSessionCaches(hasSession: (sessionId: string) => boolean): void {
  for (const map of [
    draftAgentModeBySession, draftModelIdBySession, draftModelVariantBySession,
    inFlightAgentBySession, inFlightModelBySession, latestCtxBySession,
  ] as const) {
    for (const sid of map.keys()) if (!hasSession(sid)) map.delete(sid);
  }
}

function findModelVariantsInSheet(sheet: CharacterSheetViewModel, modelId: string): readonly string[] {
  const lower = modelId.toLowerCase();
  for (const group of sheet.commandScroll.availableModelGroups ?? []) {
    for (const model of group.models ?? []) {
      if (model.id.toLowerCase() === lower) return model.variants ?? [];
    }
  }
  return sheet.commandScroll.availableVariants ?? [];
}

function resolveOptionValue(sel: HTMLSelectElement, targetValue: string): string {
  const opts = Array.from(sel.options ?? []);
  if (opts.length === 0) return targetValue;
  const lower = targetValue.toLowerCase();
  return opts.find((o) => o.value === targetValue)?.value ?? opts.find((o) => o.value.toLowerCase() === lower)?.value ?? targetValue;
}

export function computeTargetControlsDigest(sheet: CharacterSheetViewModel): string {
  const cs = sheet.commandScroll;
  const agentsSig = (cs.availableAgentModes ?? []).map((m) => m.id).join(",");
  const modelsSig = (cs.availableModelGroups ?? [])
    .map((g) => `${g.providerId}:${(g.models ?? []).map((m) => `${m.id}=${m.name}[${(m.variants ?? []).join("/")}]`).join(",")}`)
    .join("|");
  return `${cs.canSwitchAgentMode ? 1 : 0}|${agentsSig}||${cs.canSwitchModel ? 1 : 0}|${modelsSig}`;
}

export function renderTargetControlsInnerHtml(
  sheet: CharacterSheetViewModel,
  rawChar: CharacterState,
  formatCompactModeLabel: (id: string) => string,
): string {
  const cs = sheet.commandScroll;
  const selectedAgent =
    draftAgentModeBySession.get(sheet.sessionId) || cs.selectedAgentClass || rawChar.agentClass || "build";
  draftAgentModeBySession.set(sheet.sessionId, selectedAgent);

  const selectedModel =
    draftModelIdBySession.get(sheet.sessionId) || cs.selectedModelId || rawChar.modelId || "";
  if (selectedModel) draftModelIdBySession.set(sheet.sessionId, selectedModel);

  const variants = findModelVariantsInSheet(sheet, selectedModel);
  const rawVariant = draftModelVariantBySession.has(sheet.sessionId)
    ? (draftModelVariantBySession.get(sheet.sessionId) ?? null)
    : (cs.selectedModelVariant ?? rawChar.modelVariant ?? null);
  const selectedVariant = normalizeModelVariant(rawVariant, variants);
  draftModelVariantBySession.set(sheet.sessionId, selectedVariant);

  const agentSelectHtml = cs.canSwitchAgentMode
    ? `<select id="command-scroll-agent-select" class="command-scroll-agent-select" aria-label="OpenCode Agent Mode" title="OpenCode Agent Mode">${(cs.availableAgentModes ?? [])
        .map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === selectedAgent ? "selected" : ""}>${escapeHtml(formatCompactModeLabel(m.id))}</option>`)
        .join("")}</select>`
    : "";

  let modelSelectHtml = "";
  let variantSelectHtml = "";
  const modelGroups = cs.availableModelGroups ?? [];
  if (cs.canSwitchModel && modelGroups.length > 0) {
    const groupsHtml = modelGroups
      .map(
        (group) =>
          `<optgroup label="${escapeHtml(group.providerLabel)}">${group.models
            .map((m) => `<option value="${escapeHtml(m.id)}" ${m.id.toLowerCase() === selectedModel.toLowerCase() ? "selected" : ""}>${escapeHtml(m.name)}</option>`)
            .join("")}</optgroup>`,
      )
      .join("");
    modelSelectHtml = `<select id="command-scroll-model-select" class="command-scroll-model-select" aria-label="OpenCode Model" title="OpenCode Model">${groupsHtml}</select>`;
    if (variants.length > 0) {
      variantSelectHtml = `<select id="command-scroll-variant-select" class="command-scroll-variant-select" aria-label="Model Variant" title="Model Reasoning / Effort Variant" data-variants-sig="${escapeHtml(variants.join("|"))}">${renderVariantOptionsHtml(variants, selectedVariant)}</select>`;
    }
  }
  return `${agentSelectHtml}${modelSelectHtml}${variantSelectHtml}`;
}

function resolveTargetHost(slotEl: HTMLElement): HTMLElement {
  const candidate = slotEl.querySelector("#command-scroll-target-controls") as HTMLElement | null;
  return candidate && typeof candidate.querySelector === "function" ? candidate : slotEl;
}

function renderVariantOptionsHtml(variants: readonly string[], selectedVariant: string | null): string {
  const norm = normalizeModelVariant(selectedVariant, variants);
  return [
    `<option value="" ${!norm ? "selected" : ""}>Default</option>`,
    ...variants.map((v) => `<option value="${escapeHtml(v)}" ${v === norm ? "selected" : ""}>⚡ ${escapeHtml(v)}</option>`),
  ].join("");
}

function syncVariantSelectElement(
  hostEl: HTMLElement,
  variants: readonly string[],
  selectedVariant: string | null,
  onVariantChange: (selectEl: HTMLSelectElement) => void,
): void {
  const norm = normalizeModelVariant(selectedVariant, variants);
  const existing = hostEl.querySelector("#command-scroll-variant-select") as HTMLSelectElement | null;
  if (variants.length === 0) {
    existing?.remove?.();
    return;
  }
  const optionsHtml = renderVariantOptionsHtml(variants, norm);
  const sig = variants.join("|");
  if (existing) {
    if (existing.getAttribute?.("data-variants-sig") !== sig) {
      existing.setAttribute?.("data-variants-sig", sig);
      existing.innerHTML = optionsHtml;
    }
    existing.value = norm ?? "";
    return;
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function" && typeof hostEl.appendChild === "function") {
    const sel = document.createElement("select");
    sel.id = "command-scroll-variant-select";
    sel.className = "command-scroll-variant-select";
    sel.setAttribute("aria-label", "Model Variant");
    sel.setAttribute("title", "Model Reasoning / Effort Variant");
    sel.setAttribute("data-variants-sig", sig);
    sel.innerHTML = optionsHtml;
    sel.value = norm ?? "";
    sel.addEventListener("change", () => onVariantChange(sel));
    hostEl.appendChild(sel);
  }
}

function makeVariantHandler(sessionId: string, hostEl: HTMLElement): (sel: HTMLSelectElement) => void {
  return (sel: HTMLSelectElement) => {
    const ctx = latestCtxBySession.get(sessionId);
    if (!ctx) return;
    const modelSelect = hostEl.querySelector("#command-scroll-model-select") as HTMLSelectElement | null;
    const currentModelId = (
      modelSelect?.value || draftModelIdBySession.get(sessionId) || ctx.sheet.commandScroll.selectedModelId || ctx.rawChar.modelId || ""
    ).trim();
    if (!currentModelId) return;
    const prevVariant = draftModelVariantBySession.get(sessionId) ?? ctx.rawChar.modelVariant ?? null;
    const nextVariant = (sel.value || "").trim() || null;
    dispatchModelSwitch(hostEl, ctx.sheet, ctx.rawChar, ctx.deps, currentModelId, nextVariant, currentModelId, prevVariant);
  };
}

function dispatchModelSwitch(
  hostEl: HTMLElement,
  sheet: CharacterSheetViewModel,
  rawChar: CharacterState,
  deps: TargetControlsDeps,
  nextModelId: string,
  nextVariant: string | null,
  prevModelId: string,
  prevVariant: string | null,
): void {
  const sid = sheet.sessionId;
  const onVarChange = makeVariantHandler(sid, hostEl);
  draftModelIdBySession.set(sid, nextModelId);
  draftModelVariantBySession.set(sid, nextVariant);
  rawChar.modelId = nextModelId;
  if (nextVariant) rawChar.modelVariant = nextVariant;
  else delete rawChar.modelVariant;

  syncVariantSelectElement(hostEl, findModelVariantsInSheet(sheet, nextModelId), nextVariant, onVarChange);
  bumpInFlight(inFlightModelBySession, sid, 1);

  void deps
    .dispatchCommand(
      { command: "model.switch", sessionId: sid, directory: rawChar.locationDirectory, modelId: nextModelId, modelVariant: nextVariant },
      deps.onStateChanged,
    )
    .then((ok) => {
      bumpInFlight(inFlightModelBySession, sid, -1);
      if (ok) { deps.setFeedback("", false); return; }
      draftModelIdBySession.set(sid, prevModelId);
      draftModelVariantBySession.set(sid, prevVariant);
      rawChar.modelId = prevModelId;
      if (prevVariant) rawChar.modelVariant = prevVariant;
      else delete rawChar.modelVariant;
      const modelSelect = hostEl.querySelector("#command-scroll-model-select") as HTMLSelectElement | null;
      if (modelSelect) modelSelect.value = resolveOptionValue(modelSelect, prevModelId);
      syncVariantSelectElement(hostEl, findModelVariantsInSheet(sheet, prevModelId), prevVariant, onVarChange);
      const err = deps.getLastDispatchError();
      deps.setFeedback(err ? `⚠️ Model switch failed: ${err}` : "⚠️ Model switch failed", true);
    });
}

export function bindTargetControls(
  slotEl: HTMLElement,
  sheet: CharacterSheetViewModel,
  rawChar: CharacterState,
  deps: TargetControlsDeps,
): void {
  const hostEl = resolveTargetHost(slotEl);
  hostEl.setAttribute?.("data-targets-sig", computeTargetControlsDigest(sheet));
  latestCtxBySession.set(sheet.sessionId, { sheet, rawChar, deps });
  const agentSelect = hostEl.querySelector("#command-scroll-agent-select") as HTMLSelectElement | null;
  const modelSelect = hostEl.querySelector("#command-scroll-model-select") as HTMLSelectElement | null;
  const variantSelect = hostEl.querySelector("#command-scroll-variant-select") as HTMLSelectElement | null;
  const onVariantChange = makeVariantHandler(sheet.sessionId, hostEl);

  agentSelect?.addEventListener("change", () => {
    const ctx = latestCtxBySession.get(sheet.sessionId) ?? { sheet, rawChar, deps };
    const nextAgent = (agentSelect.value || "").trim();
    if (!nextAgent) return;
    const prevAgent = draftAgentModeBySession.get(sheet.sessionId) || ctx.rawChar.agentClass || ctx.sheet.commandScroll.selectedAgentClass || "build";
    draftAgentModeBySession.set(sheet.sessionId, nextAgent);
    ctx.rawChar.agentClass = nextAgent;
    bumpInFlight(inFlightAgentBySession, sheet.sessionId, 1);
    void ctx.deps
      .dispatchCommand(
        { command: "agent.switch", sessionId: sheet.sessionId, directory: ctx.rawChar.locationDirectory, agentClass: nextAgent },
        ctx.deps.onStateChanged,
      )
      .then((ok) => {
        bumpInFlight(inFlightAgentBySession, sheet.sessionId, -1);
        if (ok) { ctx.deps.setFeedback("", false); return; }
        draftAgentModeBySession.set(sheet.sessionId, prevAgent);
        ctx.rawChar.agentClass = prevAgent;
        agentSelect.value = prevAgent;
        const err = ctx.deps.getLastDispatchError();
        ctx.deps.setFeedback(err ? `⚠️ Agent switch failed: ${err}` : "⚠️ Agent switch failed", true);
      });
  });

  modelSelect?.addEventListener("change", () => {
    const ctx = latestCtxBySession.get(sheet.sessionId) ?? { sheet, rawChar, deps };
    const nextModelId = (modelSelect.value || "").trim();
    if (!nextModelId) return;
    const prevModelId = draftModelIdBySession.get(sheet.sessionId) || ctx.rawChar.modelId || ctx.sheet.commandScroll.selectedModelId;
    const prevVariant = draftModelVariantBySession.get(sheet.sessionId) ?? ctx.rawChar.modelVariant ?? null;
    const nextModelVariants = findModelVariantsInSheet(ctx.sheet, nextModelId);
    const nextVariant = prevVariant && nextModelVariants.includes(prevVariant) ? prevVariant : null;
    dispatchModelSwitch(hostEl, ctx.sheet, ctx.rawChar, ctx.deps, nextModelId, nextVariant, prevModelId, prevVariant);
  });

  variantSelect?.addEventListener("change", () => onVariantChange(variantSelect));
}

export function reconcileTargetControlsInPlace(
  slotEl: HTMLElement,
  sheet: CharacterSheetViewModel,
  rawChar: CharacterState,
  deps: TargetControlsDeps,
): void {
  const hostEl = resolveTargetHost(slotEl);
  latestCtxBySession.set(sheet.sessionId, { sheet, rawChar, deps });
  const canSwapHostHtml = hostEl !== slotEl && typeof hostEl.getAttribute === "function";
  const nextSig = computeTargetControlsDigest(sheet);
  const prevSig = canSwapHostHtml ? hostEl.getAttribute("data-targets-sig") : nextSig;

  const agentBusy = isAgentInFlight(sheet.sessionId);
  const modelBusy = isModelInFlight(sheet.sessionId);

  if (!agentBusy && sheet.commandScroll.selectedAgentClass) {
    draftAgentModeBySession.set(sheet.sessionId, sheet.commandScroll.selectedAgentClass);
  }
  if (!modelBusy) {
    if (sheet.commandScroll.selectedModelId) draftModelIdBySession.set(sheet.sessionId, sheet.commandScroll.selectedModelId);
    const curVariants = findModelVariantsInSheet(sheet, sheet.commandScroll.selectedModelId || rawChar.modelId || "");
    draftModelVariantBySession.set(sheet.sessionId, normalizeModelVariant(sheet.commandScroll.selectedModelVariant ?? null, curVariants));
  }

  if (prevSig !== nextSig) {
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusedInside = Boolean(
      activeEl &&
        (activeEl === hostEl.querySelector("#command-scroll-agent-select") ||
          activeEl === hostEl.querySelector("#command-scroll-model-select") ||
          activeEl === hostEl.querySelector("#command-scroll-variant-select")),
    );
    if (!focusedInside) {
      hostEl.setAttribute?.("data-targets-sig", nextSig);
      hostEl.innerHTML = renderTargetControlsInnerHtml(sheet, rawChar, deps.formatCompactModeLabel);
      bindTargetControls(slotEl, sheet, rawChar, deps);
      return;
    }
  }

  const existingModeSel = hostEl.querySelector("#command-scroll-agent-select") as HTMLSelectElement | null;
  if (existingModeSel && !agentBusy && sheet.commandScroll.selectedAgentClass) {
    existingModeSel.value = resolveOptionValue(existingModeSel, sheet.commandScroll.selectedAgentClass);
  }
  const existingModelSel = hostEl.querySelector("#command-scroll-model-select") as HTMLSelectElement | null;
  if (existingModelSel && !modelBusy && sheet.commandScroll.selectedModelId) {
    existingModelSel.value = resolveOptionValue(existingModelSel, sheet.commandScroll.selectedModelId);
  }
  if (!modelBusy) {
    const curModelId = sheet.commandScroll.selectedModelId || existingModelSel?.value || rawChar.modelId || "";
    const variants = findModelVariantsInSheet(sheet, curModelId);
    syncVariantSelectElement(hostEl, variants, normalizeModelVariant(sheet.commandScroll.selectedModelVariant ?? null, variants), makeVariantHandler(sheet.sessionId, hostEl));
  }
}

export function readSelectedTargetsForSend(
  slotEl: HTMLElement,
  sheet: CharacterSheetViewModel,
): { agentClass?: string; modelId?: string; modelVariant?: string | null } {
  const hostEl = resolveTargetHost(slotEl);
  const agentSelect = hostEl.querySelector("#command-scroll-agent-select") as HTMLSelectElement | null;
  const modelSelect = hostEl.querySelector("#command-scroll-model-select") as HTMLSelectElement | null;
  const variantSelect = hostEl.querySelector("#command-scroll-variant-select") as HTMLSelectElement | null;

  const chosenAgent = (agentSelect?.value || draftAgentModeBySession.get(sheet.sessionId) || sheet.commandScroll.selectedAgentClass || "").trim();
  const chosenModel = (modelSelect?.value || draftModelIdBySession.get(sheet.sessionId) || sheet.commandScroll.selectedModelId || "").trim();
  const chosenVariant = variantSelect
    ? ((variantSelect.value || "").trim() || null)
    : (draftModelVariantBySession.has(sheet.sessionId)
        ? (draftModelVariantBySession.get(sheet.sessionId) ?? null)
        : (sheet.commandScroll.selectedModelVariant ?? null));

  return {
    ...(sheet.commandScroll.canSwitchAgentMode && chosenAgent ? { agentClass: chosenAgent } : {}),
    ...(sheet.commandScroll.canSwitchModel && chosenModel ? { modelId: chosenModel, modelVariant: chosenVariant } : {}),
  };
}
