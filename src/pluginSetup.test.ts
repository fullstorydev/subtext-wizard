import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectedAgent } from './agents/types.js';
import { clackStub, makeOptions } from './test/helpers.js';

const clack = clackStub();
vi.mock('@clack/prompts', () => clack);

const runTerminalAgent = vi.fn();
vi.mock('./agents/helpers.js', () => ({ runTerminalAgent }));

let home: string;
let dir: string;
vi.mock('node:os', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:os')>();
  return { ...real, default: { ...real, homedir: () => home } };
});

const { offerPluginSetup, PLUGIN_SPEC } = await import('./pluginSetup.js');

function agent(id: string, binaryPath?: string): DetectedAgent {
  return { definition: { id, name: id, kind: 'terminal' }, binaryPath } as unknown as DetectedAgent;
}

const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf8'));
const noop = () => {};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'wiz-home-'));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wiz-app-'));
  vi.clearAllMocks();
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

describe('offerPluginSetup', () => {
  it('writes the Fullstory MCP server and drops our legacy subtext entry (Claude Code, EU)', async () => {
    const file = path.join(dir, '.mcp.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          subtext: { type: 'http', url: 'https://api.eu1.fullstory.com/mcp/subtext' },
          other: { command: 'x' },
        },
      }),
    );
    await offerPluginSetup(agent('claude-code', '/bin/claude'), 'eu', makeOptions({ dir }), noop);
    expect((await readJson(file)).mcpServers).toEqual({
      fullstory: { type: 'http', url: 'https://api.eu1.fullstory.com/mcp/fullstory' },
      other: { command: 'x' },
    });
  });

  it("leaves a user's custom subtext server alone", async () => {
    const file = path.join(home, '.gemini', 'settings.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const custom = { url: 'http://localhost:9000/mcp' };
    await fs.writeFile(file, JSON.stringify({ mcpServers: { subtext: custom } }));
    await offerPluginSetup(agent('gemini'), 'us', makeOptions({ dir }), noop);
    const servers = (await readJson(file)).mcpServers;
    expect(servers.subtext).toEqual(custom);
    expect(servers.fullstory.url).toBe('https://api.fullstory.com/mcp/fullstory');
  });

  it('replaces the legacy Codex table with a fullstory one', async () => {
    const file = path.join(home, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      'model = "x"\n\n[mcp_servers.subtext]\nurl = "https://api.fullstory.com/mcp/subtext"\n\n[profiles.a]\nk = 1\n',
    );
    await offerPluginSetup(agent('codex'), 'us', makeOptions({ dir }), noop);
    const toml = await fs.readFile(file, 'utf8');
    expect(toml).not.toContain('mcp_servers.subtext');
    expect(toml).toContain('[profiles.a]');
    expect(toml).toContain('[mcp_servers.fullstory]\nurl = "https://api.fullstory.com/mcp/fullstory"');
  });

  it('installs the Fullstory plugin and cleans up raw entries (Claude Code, NA)', async () => {
    runTerminalAgent.mockResolvedValue(0);
    const file = path.join(dir, '.mcp.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        mcpServers: { subtext: { type: 'http', url: 'https://api.fullstory.com/mcp/subtext' } },
      }),
    );
    await offerPluginSetup(agent('claude-code', '/bin/claude'), 'us', makeOptions({ dir }), noop);
    expect(runTerminalAgent).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['plugin', 'install', PLUGIN_SPEC] }),
    );
    expect((await readJson(file)).mcpServers).toEqual({});
  });

  it('tells the user to uninstall the old Subtext plugin', async () => {
    const pluginsFile = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
    await fs.mkdir(path.dirname(pluginsFile), { recursive: true });
    await fs.writeFile(
      pluginsFile,
      JSON.stringify({
        plugins: {
          [PLUGIN_SPEC]: [{ scope: 'user' }],
          'subtext@subtext-marketplace': [{ scope: 'user' }],
        },
      }),
    );
    await offerPluginSetup(agent('claude-code', '/bin/claude'), 'us', makeOptions({ dir }), noop);
    expect(runTerminalAgent).not.toHaveBeenCalled();
    expect(clack.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('claude plugin uninstall subtext@subtext-marketplace'),
    );
  });
});
