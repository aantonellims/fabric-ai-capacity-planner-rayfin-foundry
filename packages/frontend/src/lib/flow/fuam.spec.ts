import { describe, expect, it } from 'vitest';

import { FUAM_PIPELINE, fuamRefreshLink, fuamState } from './fuam';

const WORKSPACE = 'fab1c001-0000-4000-8000-000000000001';
const PIPELINE = 'fab1c005-0000-4000-8000-000000000005';

describe('fuamRefreshLink', () => {
  it('opens the refresh pipeline in the Fabric portal, where whoever runs it does so as themselves', () => {
    expect(fuamRefreshLink({ workspaceId: WORKSPACE, pipelineId: PIPELINE })).toEqual({
      label: `Refresh FUAM: open ${FUAM_PIPELINE} and press Run`,
      href: `https://app.fabric.microsoft.com/groups/${WORKSPACE}/pipelines/${PIPELINE}`,
    });
  });

  it('opens the workspace of FUAM when the pipeline is not known', () => {
    expect(fuamRefreshLink({ workspaceId: WORKSPACE })).toEqual({
      label: `Refresh FUAM: open its workspace and run ${FUAM_PIPELINE}`,
      href: `https://app.fabric.microsoft.com/groups/${WORKSPACE}/list`,
    });
    expect(fuamRefreshLink({ workspaceId: WORKSPACE, pipelineId: 'not an id' })?.href).toBe(`https://app.fabric.microsoft.com/groups/${WORKSPACE}/list`);
  });

  it('follows the portal address of the build, without a trailing slash', () => {
    expect(fuamRefreshLink({ portalUrl: 'https://app.powerbi.com//', workspaceId: WORKSPACE, pipelineId: PIPELINE })?.href).toBe(
      `https://app.powerbi.com/groups/${WORKSPACE}/pipelines/${PIPELINE}`
    );
  });

  it('gives no link when the build does not say where FUAM is, or says it in a way that cannot be trusted', () => {
    expect(fuamRefreshLink({})).toBeNull();
    expect(fuamRefreshLink({ workspaceId: '  ', pipelineId: PIPELINE })).toBeNull();
    expect(fuamRefreshLink({ workspaceId: 'javascript:alert(1)' })).toBeNull();
    expect(fuamRefreshLink({ portalUrl: 'javascript:alert(1)//', workspaceId: WORKSPACE })).toBeNull();
    expect(fuamRefreshLink({ portalUrl: 'http://app.fabric.microsoft.com', workspaceId: WORKSPACE })).toBeNull();
  });
});

describe('fuamState', () => {
  it('calls a reading up to date within 6 hours, recent after that, and stale when the planner says it is', () => {
    expect(fuamState({ ageHours: 0, stale: false })).toBe('fresh');
    expect(fuamState({ ageHours: 6, stale: false })).toBe('fresh');
    expect(fuamState({ ageHours: 7, stale: false })).toBe('recent');
    expect(fuamState({ ageHours: null, stale: false })).toBe('recent');
    expect(fuamState({ ageHours: 2, stale: true })).toBe('stale');
  });
});
