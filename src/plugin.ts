import * as p from '@clack/prompts';
import type { DetectedAgent } from './agents/types.js';
import { apiBaseUrl, type Region } from './config.js';
import { CancelledError } from './integrations.js';

/** Realm-aware Fullstory MCP URL. The packaged Fullstory plugin
 * (fullstorydev/fullstory-skills) ships the NA endpoint only; EU orgs must
 * use this URL as a raw server. HTTP only, no local process required. */
export function fullstoryMcpUrl(region: Region): string {
  return `${apiBaseUrl(region)}/mcp/fullstory`;
}

/** The deprecated Subtext MCP endpoint. Only used to recognize and clean up
 * entries left by older wizard runs or the old Subtext plugin. */
export function legacySubtextMcpUrl(region: Region): string {
  return `${apiBaseUrl(region)}/mcp/subtext`;
}

const REMOVE_LEGACY =
  "If you added the Subtext plugin or a 'subtext' MCP server before, remove it so the agent doesn't load both.";

/** Per-agent install steps, following the fullstorydev/fullstory-skills README.
 * The marketplace plugin is NA-only, so EU orgs get the raw EU URL instead. */
function instructions(agentId: string, agentName: string, mcpUrl: string, region: Region): string {
  if (region === 'eu') {
    switch (agentId) {
      case 'claude-desktop':
        return [
          'This org is in the EU data region. The Fullstory plugin only includes the NA MCP server.',
          'In Claude Desktop, open Settings → Connectors → “Add custom connector”',
          `and add the EU Fullstory MCP server:\n${mcpUrl}`,
          '',
          REMOVE_LEGACY,
        ].join('\n');
      default:
        return [
          'This org is in the EU data region. The Fullstory plugin only includes the NA MCP server.',
          `Add the EU Fullstory MCP server to ${agentName}'s MCP settings:\n${mcpUrl}`,
          '',
          REMOVE_LEGACY,
        ].join('\n');
    }
  }

  switch (agentId) {
    case 'cursor':
      return [
        'In a Cursor agent chat, run:  /add-plugin fullstory',
        '(or add “Fullstory” from the plugin Marketplace), then click Authenticate.',
        '',
        REMOVE_LEGACY,
      ].join('\n');
    case 'claude-desktop':
      return [
        'In Claude Desktop, open Customize → Plugins → Discover, add “Fullstory”,',
        "then connect it from the plugin's Connectors tab and sign in.",
        '',
        REMOVE_LEGACY,
      ].join('\n');
    default:
      return [
        `Add the Fullstory MCP server to ${agentName}'s MCP settings:\n${mcpUrl}`,
        '',
        REMOVE_LEGACY,
      ].join('\n');
  }
}

/**
 * Walk the user through installing the Fullstory plugin in their GUI agent
 * before we hand off, so the agent can review sessions once capture works.
 * EU orgs skip the marketplace plugin (NA MCP only) and add the EU server by
 * hand. Declining is fine: the install itself doesn't need the MCP server.
 */
export async function guidePluginSetup(agent: DetectedAgent, region: Region): Promise<boolean> {
  const name = agent.definition.name;
  const mcpUrl = fullstoryMcpUrl(region);
  if (region === 'eu') {
    p.log.step(
      `First, add the EU Fullstory MCP server in ${name}. The marketplace plugin only includes the NA server.`,
    );
  } else {
    p.log.step(
      `First, set up the Fullstory plugin in ${name}. It gives the agent tools and skills to review your sessions.`,
    );
  }
  p.note(instructions(agent.definition.id, name, mcpUrl, region), 'Fullstory plugin setup');
  const done = await p.confirm({
    message:
      region === 'eu'
        ? `Is the EU Fullstory MCP server added in ${name}? ("No" continues without it; the install still works.)`
        : `Is the Fullstory plugin set up in ${name}? ("No" continues without it; the install still works.)`,
  });
  if (p.isCancel(done)) throw new CancelledError();
  if (!done) {
    p.log.info(
      region === 'eu'
        ? 'Continuing without the EU MCP server. You can add it any time.'
        : 'Continuing without the plugin. You can add it any time.',
    );
  }
  return done;
}
