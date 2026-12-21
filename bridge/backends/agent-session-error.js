export class AgentSessionError extends Error {
  constructor(message, code = 'AGENT_SESSION_ENDED') {
    super(message);
    this.name = 'AgentSessionError';
    this.code = code;
  }
}
