import { z } from "zod";
import { PluginDigest, PluginRef } from "./values.ts";

const owner = "[a-zA-Z0-9][a-zA-Z0-9-]{0,38}";
export const PluginRepository = z
  .string()
  .regex(new RegExp(`^${owner}/[a-zA-Z0-9_][.a-zA-Z0-9_-]{0,99}$`))
  .refine((s) => !s.endsWith(".") && !s.includes(".."));
const branch = z
  .string()
  .max(180)
  .regex(/^\w[a-zA-Z0-9_./-]*$/)
  .refine(
    (s) =>
      !s.includes("..") &&
      s.split("/").every((p) => p && !p.startsWith(".") && !p.endsWith(".") && !p.endsWith(".lock")),
  );
const commit = z.string().regex(/^[0-9a-f]{40}$/);
export const PluginBranch = z.strictObject({ repo: PluginRepository, head: branch, headSha: commit });
export type PluginBranch = z.infer<typeof PluginBranch>;
export const PluginPullAccount = z.strictObject({
  id: PluginRef,
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((s) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s)),
  revision: PluginDigest,
});
export type PluginPullAccount = z.infer<typeof PluginPullAccount>;
export const PluginPullTarget = PluginBranch.extend({ accounts: z.array(PluginPullAccount).max(64) });
export type PluginPullTarget = z.infer<typeof PluginPullTarget>;
const text = z
  .string()
  .min(1)
  .refine((s) => s.trim() === s && !/(?![\n\t])\p{Cc}|\p{Cf}|\p{Cs}/u.test(s));
export const PluginPullContent = z.strictObject({
  title: text.max(150).refine((s) => !/[\t\n]/u.test(s)),
  body: text.max(8192),
});
export const PluginPullRequest = PluginBranch.extend({
  runId: PluginRef,
  base: branch,
  accountId: PluginRef,
  revision: PluginDigest,
  lookupOnly: z.boolean().optional(),
  title: z.string().max(150),
  body: z.string().max(8192),
}).refine((r) =>
  r.lookupOnly
    ? r.title === "" && r.body === ""
    : PluginPullContent.safeParse({ title: r.title, body: r.body }).success,
);
export type PluginPullRequest = z.infer<typeof PluginPullRequest>;
export const PluginPullComparison = PluginBranch.extend({
  base: branch,
  baseSha: commit,
  mergeBase: commit,
  commits: z.array(commit).min(1).max(32),
  diff: z.string().min(1).max(65536),
  visibility: z.enum(["public", "private", "internal"]),
  repositoryId: z.int().positive(),
  userId: z.int().positive(),
  login: z.string().regex(new RegExp(`^${owner}$`)),
});
export type PluginPullComparison = z.infer<typeof PluginPullComparison>;
const link = z
  .string()
  .max(256)
  .regex(new RegExp(`^https://github[.]com/${owner}/[a-zA-Z0-9_][.a-zA-Z0-9_-]{0,99}/pull/[1-9][0-9]*$`));
export const PluginPullState = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["available", "submitting", "declined", "unknown"]) }),
  z.strictObject({ status: z.literal("created"), url: link }),
  z.strictObject({ status: z.literal("confirmed"), number: z.int().positive() }),
]);
export type PluginPullState = z.infer<typeof PluginPullState>;
export const PluginPullReview = z.discriminatedUnion("status", [
  PluginPullComparison.extend({
    status: z.literal("review"),
    title: PluginPullContent.shape.title,
    body: text.max(8500),
    handle: PluginRef,
    requestDigest: PluginDigest,
    expiresAt: z.int().positive(),
  }),
  z.strictObject({ status: z.literal("existing"), url: link }),
  z.strictObject({ status: z.enum(["unknown", "absent"]) }),
]);
export type PluginPullReview = z.infer<typeof PluginPullReview>;
