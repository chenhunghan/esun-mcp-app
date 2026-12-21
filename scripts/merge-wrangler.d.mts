// Types for merge-wrangler.mjs (plain JavaScript, run by the update workflow).
export interface ScannedValue {
  path: (string | number)[];
  start: number;
  end: number;
  close?: number;
}
export function scan(text: string): ScannedValue[];
/** The JSONC text as a plain value (comments and trailing commas allowed). */
// oxlint-disable-next-line no-explicit-any
export function parse(text: string): any;
export function deploymentValues(config: unknown): { path?: string[]; section?: string; binding?: string; key?: string; value: unknown }[];
export function carryOver(release: string, yours: unknown): string;
export function keepsDeployment(merged: string, yours: unknown): boolean;
export function mergeWrangler(oursText: string, baseText: string | null | undefined, newText: string): { text: string; how: string };
