import type { RuntimeSettings } from "./types.js";

export const sandboxModes = ["read-only", "workspace-write", "danger-full-access"] as const;
export const approvalPolicies = ["on-request", "untrusted", "never"] as const;
export type SandboxMode = typeof sandboxModes[number];
export type ApprovalPolicy = typeof approvalPolicies[number];
export type PermissionUpdate = { sandbox?: SandboxMode; approvalPolicy?: ApprovalPolicy };

const sandboxNames = {
  "read-only": "readOnly",
  "workspace-write": "workspaceWrite",
  "danger-full-access": "dangerFullAccess",
};

export function permissionsFromRuntime(settings?: RuntimeSettings): PermissionUpdate {
  return {
    sandbox: sandboxModes.find((mode) => settings?.sandbox === mode || settings?.sandbox === sandboxNames[mode]),
    approvalPolicy: approvalPolicies.find((policy) => settings?.approvalPolicy === policy),
  };
}
