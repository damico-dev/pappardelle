/** Which agents can stand in for each other when an account runs short. */
export const AGENT_CLASSES = ['deep', 'standard', 'light', 'fast'] as const;

export type AgentClass = (typeof AGENT_CLASSES)[number];
