const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i;

/** Unwrap a reply that is exactly one Markdown code fence. Anything else is returned unchanged. */
export function stripJsonFence(reply: string): string {
  const match = fenced.exec(reply.trim());
  return match?.[1] ?? reply;
}
