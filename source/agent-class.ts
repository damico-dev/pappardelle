/** Which agents can stand in for each other: `class` on an agent profile. */
export const AGENT_CLASSES = ['deep', 'standard', 'light'] as const;

export type AgentClass = (typeof AGENT_CLASSES)[number];
