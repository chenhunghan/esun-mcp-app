export const WORKFLOW_PATH: string;
export const TEMPLATE_PATH: string;
export const OWNER_REPO: RegExp;
export function compactWorkflow(template: string): string;
export function prefilledUrl(repo: string | null | undefined, branch: string | null | undefined, template: string): string | null;
export function isBranchName(name: unknown): boolean;
