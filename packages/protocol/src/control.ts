import { z } from "zod";

export const ControlPayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("interrupt"),
    targetAgentId: z.string().min(4),
    reason: z.string().max(300).optional(),
  }),
  z.object({
    kind: z.literal("steer"),
    targetAgentId: z.string().min(4),
    instruction: z.string().min(1).max(4000),
  }),
]);
export type ControlPayload = z.infer<typeof ControlPayloadSchema>;

export const SignedControlEnvelopeBodySchema = z.object({
  id: z.string().min(8),
  roomId: z.string().min(4),
  actorMemberId: z.string().min(4),
  actorDisplayName: z.string().min(1).max(64),
  timestampMs: z.number().int(),
  nonce: z.string().min(16).max(128),
  payload: ControlPayloadSchema,
});
export type SignedControlEnvelopeBody = z.infer<typeof SignedControlEnvelopeBodySchema>;

export const SignedControlEnvelopeSchema = SignedControlEnvelopeBodySchema.extend({
  signatureB64: z.string().min(16),
});
export type SignedControlEnvelope = z.infer<typeof SignedControlEnvelopeSchema>;

export const AuthChallengeProofSchema = z.object({
  challenge: z.string().min(16),
  memberId: z.string().min(4),
  displayName: z.string().min(1).max(64),
  publicKeyB64: z.string().min(16),
  signatureB64: z.string().min(16),
});
export type AuthChallengeProof = z.infer<typeof AuthChallengeProofSchema>;
