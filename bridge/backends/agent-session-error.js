export class AgentSessionError extends Error {
  constructor(message, code = 'AGENT_SESSION_ENDED', { errorKey, errorParams } = {}) {
    super(message);
    this.name = 'AgentSessionError';
    this.code = code;
    if (errorKey) this.errorKey = errorKey;
    if (errorParams) this.errorParams = errorParams;
  }
}
