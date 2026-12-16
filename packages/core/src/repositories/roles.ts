import {
  AgentRoleTemplate,
  DEFAULT_MAIN_AGENT_ID,
  HELM_AGENT_NAME,
  HELM_AGENT_SLUG,
  type AgentId,
  type AgentKind,
  type AgentRole,
  type ModelConfig,
  type PolicyProfile,
  type PolicyRule,
  type TaskDomain,
} from "@helm/protocol";
import { badRequest, notFound } from "../util/errors";
import { compact, parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface RoleRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  kind: string;
  default_domain: string;
  system_instructions: string;
  model_config_json: string;
  allowed_tools_json: string;
  allowed_mcp_servers_json: string;
  policy_profile_json: string;
  auto_archive_side_chats: number;
  is_default_pack: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

type StoredModelConfig = ModelConfig & Pick<AgentRole, "preferredPodId" | "podOverrides">;

const roleFromRow = (r: RoleRow): AgentRole => {
  const { preferredPodId, podOverrides, ...modelConfig } = parseJson<StoredModelConfig>(
    r.model_config_json, {} as StoredModelConfig,
  );
  return compact({
    id: r.id as AgentId,
    slug: r.slug,
    name: r.name,
    description: r.description,
    kind: r.kind as AgentKind,
    defaultDomain: r.default_domain as TaskDomain,
    systemInstructions: r.system_instructions,
    modelConfig,
    preferredPodId,
    podOverrides,
    allowedTools: parseJson<string[]>(r.allowed_tools_json, []),
    allowedMcpServers: parseJson<string[]>(r.allowed_mcp_servers_json, []),
    policyProfile: parseJson<PolicyProfile>(r.policy_profile_json, {} as PolicyProfile),
    autoArchiveSideChats: r.auto_archive_side_chats === 1,
    isDefaultPack: r.is_default_pack === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });
};

const roleFields = (role: AgentRoleTemplate) => ({
  slug: role.slug,
  name: role.name,
  description: role.description,
  kind: role.kind,
  default_domain: role.defaultDomain,
  system_instructions: role.systemInstructions,
  model_config_json: toJson({ ...role.modelConfig, preferredPodId: role.preferredPodId, podOverrides: role.podOverrides }),
  allowed_tools_json: toJson(role.allowedTools),
  allowed_mcp_servers_json: toJson(role.allowedMcpServers),
  policy_profile_json: toJson(role.policyProfile),
  auto_archive_side_chats: role.autoArchiveSideChats ? 1 : 0,
  is_default_pack: role.isDefaultPack ? 1 : 0,
});

export class RoleRepository {
  constructor(private readonly ctx: CoreContext) {}

  list(opts: { includeDeleted?: boolean } = {}): AgentRole[] {
    return this.ctx.db
      .all<RoleRow>(
        `SELECT * FROM agent_roles ${opts.includeDeleted ? "" : "WHERE deleted_at IS NULL"} ORDER BY created_at, id`,
      )
      .map(roleFromRow);
  }

  get(id: string): AgentRole | undefined {
    const r = this.ctx.db.get<RoleRow>("SELECT * FROM agent_roles WHERE id = ? AND deleted_at IS NULL", id);
    return r ? roleFromRow(r) : undefined;
  }

  getBySlug(slug: string): AgentRole | undefined {
    const r = this.ctx.db.get<RoleRow>(
      "SELECT * FROM agent_roles WHERE slug = ? AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1",
      slug.replace(/^@/, ""),
    );
    return r ? roleFromRow(r) : undefined;
  }

  require(id: string): AgentRole {
    const r = this.get(id);
    if (!r) throw notFound("agent role", id);
    return r;
  }

  /**
   * `agents.upsert`: configure the one Helm agent. Helm is always
   * `DEFAULT_MAIN_AGENT_ID` with slug `helm`; it is created when missing.
   */
  upsert(input: { id?: string; role: unknown }): { role: AgentRole } {
    if (input.id && input.id !== DEFAULT_MAIN_AGENT_ID) throw notFound("agent role", input.id);
    const role = AgentRoleTemplate.parse({ ...(input.role as object), slug: HELM_AGENT_SLUG, name: HELM_AGENT_NAME });
    return this.ctx.db.tx(() => {
      const now = nowOf(this.ctx);
      if (this.get(DEFAULT_MAIN_AGENT_ID)) {
        this.ctx.oplog.commit("agent_roles", DEFAULT_MAIN_AGENT_ID, "patch", { ...roleFields(role), updated_at: now });
      } else {
        this.ctx.oplog.commit("agent_roles", DEFAULT_MAIN_AGENT_ID, "upsert", {
          id: DEFAULT_MAIN_AGENT_ID,
          ...roleFields(role),
          created_at: now,
          updated_at: now,
          deleted_at: null,
        });
      }
      return { role: this.require(DEFAULT_MAIN_AGENT_ID) };
    });
  }

  /** Whether a role row ever existed under `id` (live or soft-deleted, or a replicated tombstone). */
  everExisted(id: string): boolean {
    return !!this.ctx.db.get("SELECT 1 FROM agent_roles WHERE id = ?", id) ||
      !!this.ctx.db.get("SELECT 1 FROM sync_entity_state WHERE entity_id = ?", id);
  }

  /**
   * Create a role under a fixed id with a seed op (minimum HLC), so pods that
   * seed the same role independently converge on one row and any real edit
   * or delete — local or replicated — wins over the seed.
   */
  seed(id: AgentId, template: AgentRoleTemplate): AgentRole {
    const role = AgentRoleTemplate.parse(template);
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("agent_roles", id, "upsert", {
      id,
      ...roleFields(role),
      created_at: now,
      updated_at: now,
      deleted_at: null,
    }, { seed: true });
    return this.require(id);
  }

  /** Prepend a rule to a role's policy profile (first match wins, so new rules take precedence). */
  addPolicyRule(roleId: string, rule: PolicyRule): AgentRole {
    const role = this.require(roleId);
    if (!rule.id || !rule.toolPattern) throw badRequest("policy rule requires id and toolPattern");
    const rules = [rule, ...role.policyProfile.rules.filter((r) => r.id !== rule.id)];
    this.ctx.oplog.commit("agent_roles", roleId, "patch", {
      policy_profile_json: toJson({ ...role.policyProfile, rules }),
      updated_at: nowOf(this.ctx),
    });
    return this.require(roleId);
  }
}
