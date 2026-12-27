import type { CoworkerTemplate, CreateCoworkerRequest } from "@hydra/protocol";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import {
  DEFAULT_STARTER_TEMPLATES,
  formatSkillsInput,
  parseSkillsInput,
  slugifyCoworkerId,
} from "./coworkerUtils.js";

export type RecruitTab = "ai_draft" | "templates" | "custom";

export interface RecruitFormState {
  id: string;
  scopeRoot: string;
  autoTrust?: boolean;
  name: string;
  title: string;
  avatar: string;
  color: string;
  description: string;
  cli: string;
  model: string;
  effort: string;
  cliPermission: string;
  skillsText: string;
  soulMd: string;
  memoryMd: string;
}

export function createBlankRecruitForm(defaultScopeRoot = ""): RecruitFormState {
  return {
    id: "",
    scopeRoot: defaultScopeRoot,
    autoTrust: false,
    name: "",
    title: "",
    avatar: "",
    color: "accent",
    description: "",
    cli: "agy",
    model: "",
    effort: "",
    cliPermission: "default",
    skillsText: "",
    soulMd: "# Mission\n\nDescribe this coworker's expertise, principles, and boundaries.\n",
    memoryMd: "",
  };
}

export function templateToFormState(
  tpl: CoworkerTemplate,
  defaultScopeRoot = ""
): RecruitFormState {
  return {
    id: tpl.id || slugifyCoworkerId(tpl.name),
    scopeRoot: defaultScopeRoot,
    autoTrust: false,
    name: tpl.name,
    title: tpl.title ?? "",
    avatar: tpl.avatar ?? "",
    color: tpl.color ?? "accent",
    description: tpl.description ?? "",
    cli: tpl.runtime.cli || "agy",
    model: tpl.runtime.model ?? "",
    effort: tpl.runtime.effort ?? "",
    cliPermission: tpl.permissions.cli_permission || "default",
    skillsText: formatSkillsInput(tpl.skills),
    soulMd: tpl.soul_md,
    memoryMd: "",
  };
}

export function mergeStarterTemplates(
  serverTemplates?: ReadonlyArray<CoworkerTemplate>
): CoworkerTemplate[] {
  if (serverTemplates && serverTemplates.length > 0) {
    return [...serverTemplates];
  }
  return [...DEFAULT_STARTER_TEMPLATES];
}

export function filterTemplatesByCategory(
  templates: ReadonlyArray<CoworkerTemplate>,
  category: string
): CoworkerTemplate[] {
  if (!category || category === "All") return [...templates];
  return templates.filter((t) => t.category === category);
}

export function sanitizeSlugInputWhileTyping(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 48);
}

export function applyRecruitNameChange(
  prev: RecruitFormState,
  nextName: string,
  idTouched: boolean
): RecruitFormState {
  return {
    ...prev,
    name: nextName,
    id: idTouched ? prev.id : slugifyCoworkerId(nextName),
  };
}

export function buildCreateCoworkerPayload(
  form: RecruitFormState
): CreateCoworkerRequest {
  const effectiveId = slugifyCoworkerId(form.id) || slugifyCoworkerId(form.name);
  const scopeRoot = normalizeDirPath(form.scopeRoot);
  return {
    id: effectiveId,
    scope_root: scopeRoot || undefined,
    name: form.name.trim(),
    title: form.title.trim(),
    avatar: form.avatar.trim() || undefined,
    color: form.color.trim() || undefined,
    description: form.description.trim() || undefined,
    runtime: {
      cli: form.cli.trim() || "agy",
      model: form.model.trim() || undefined,
      effort: form.effort.trim() || undefined,
    },
    permissions: {
      cli_permission: form.cliPermission || "default",
    },
    skills: parseSkillsInput(form.skillsText),
    soul_md: form.soulMd,
    memory_md: form.memoryMd.trim() ? form.memoryMd : undefined,
    ...(scopeRoot && form.autoTrust ? { auto_trust: true } : {}),
  };
}
