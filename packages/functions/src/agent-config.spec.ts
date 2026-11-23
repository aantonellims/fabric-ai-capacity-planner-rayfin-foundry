import { describe, expect, it } from 'vitest';

import { DEFAULT_AGENT_NAME, SETTING_NAMES, agentBaseUrl, readAgentTarget } from './agent-config.js';

const ENDPOINT = 'https://cog-abc123.services.ai.azure.com/api/projects/cuplanner-project';

describe('readAgentTarget', () => {
  it('has no target until the project endpoint is set, and says how to set it', () => {
    for (const projectEndpoint of [undefined, null, '', '   ']) {
      const read = readAgentTarget({ projectEndpoint });
      expect(read.target).toBeNull();
      expect(read.problem).toContain(SETTING_NAMES.projectEndpoint);
      expect(read.problem).toContain('not connected');
    }
  });

  it('uses the default agent name unless one is set, and drops a trailing slash', () => {
    expect(readAgentTarget({ projectEndpoint: `${ENDPOINT}/` })).toEqual({
      target: { projectEndpoint: ENDPOINT, agentName: DEFAULT_AGENT_NAME },
    });
    expect(readAgentTarget({ projectEndpoint: ENDPOINT, agentName: ' my-advisor ' }).target).toEqual({
      projectEndpoint: ENDPOINT,
      agentName: 'my-advisor',
    });
  });

  it('refuses an address that is not a Foundry project, because the owner token is sent to it', () => {
    for (const projectEndpoint of [
      'http://cog-abc.services.ai.azure.com/api/projects/p',
      'https://evil.example.com/api/projects/p',
      'https://cog-abc.services.ai.azure.com.evil.example/api/projects/p',
      'https://user:pw@cog-abc.services.ai.azure.com/api/projects/p',
      'https://cog-abc.services.ai.azure.com:8443/api/projects/p',
      'https://cog-abc.services.ai.azure.com/api/projects/p/agents/x',
      'https://cog-abc.services.ai.azure.com/api/projects/p?x=1',
      'https://cog-abc.openai.azure.com/api/projects/p',
      'not a url',
    ]) {
      const read = readAgentTarget({ projectEndpoint });
      expect(read.target, projectEndpoint).toBeNull();
      expect(read.problem).toContain('not the address of a Foundry project');
    }
  });

  it('refuses an agent name that could change the path', () => {
    for (const agentName of ['../x', 'a/b', 'a b', '-lead', 'x'.repeat(64)]) {
      const read = readAgentTarget({ projectEndpoint: ENDPOINT, agentName });
      expect(read.target, agentName).toBeNull();
      expect(read.problem).toContain(SETTING_NAMES.agentName);
    }
  });
});

describe('agentBaseUrl', () => {
  it('is the OpenAI protocol endpoint of the agent in the project', () => {
    expect(agentBaseUrl({ projectEndpoint: ENDPOINT, agentName: 'cu-planner-advisor' })).toBe(
      `${ENDPOINT}/agents/cu-planner-advisor/endpoint/protocols/openai`
    );
  });
});
