import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { runTerminalAgent } from './agents/helpers.js';
import { MANUAL_CHOICE } from './agents/index.js';
import type { DetectedAgent } from './agents/types.js';
import type { Region, WizardOptions } from './config.js';
import { readableNoteBody } from './logo.js';
import { fullstoryMcpUrl, legacySubtextMcpUrl } from './plugin.js';

/**
 * Post-install plugin setup for terminal harnesses and the manual path.
 * Once the coding agent has run the install prompt, wire the Fullstory MCP
 * into that same harness so it can review captured sessions in later
 * conversations. GUI apps never reach here; they get plugin.ts's
 * guidePluginSetup before the handoff.
 *
 * The packaged Fullstory plugin is preferred for NA orgs where one exists,
 * because it bundles skills alongside the MCP server: Claude Code and Gemini
 * CLI install it via their own CLIs. The plugin ships the NA endpoint only.
 * EU orgs skip it and get a raw MCP server entry at the EU URL, so the agent
 * talks to the same realm as the capture snippet. Harnesses without a plugin
 * get the raw entry written straight into their own config file (Codex
 * TOML). Declines and unparseable configs get instructions instead.
 *
 * The Subtext MCP server is deprecated in favor of the Fullstory one. Any
 * `subtext` entry pointing at our legacy endpoint is removed whenever we set
 * up Fullstory, so the agent doesn't load both.
 */

const EU_PLUGIN_IS_NA_ONLY =
  'This org is in the EU data region. The Fullstory plugin only includes the NA MCP server.';

/** Repo for the Gemini extension (gemini-extension.json); the same plugin is
 * listed in Claude Code's official marketplace. */
export const PLUGIN_REPO_URL = 'https://github.com/fullstorydev/fullstory-skills';
export const PLUGIN_SPEC = 'fullstory@claude-plugins-official';
/** The deprecated Subtext plugin, flagged for removal when found. */
export const LEGACY_PLUGIN_SPEC = 'subtext@subtext-marketplace';

const SERVER_NAME = 'fullstory';
const LEGACY_SERVER_NAME = 'subtext';

const WHY_PLUGIN =
  'The Fullstory plugin gives your coding agent tools and skills to replay and review the sessions you just set up capturing.';

const REMOVE_LEGACY =
  "If you added the Subtext plugin or a 'subtext' MCP server before, remove it so the agent doesn't load both.";

/** The generic MCP server entry, for harnesses without a specific format. */
export function manualMcpConfig(region: Region): string {
  return JSON.stringify(
    { mcpServers: { [SERVER_NAME]: { type: 'http', url: fullstoryMcpUrl(region) } } },
    null,
    2,
  );
}

function indent(block: string): string[] {
  return block.split('\n').map((line) => `  ${line}`);
}

function prettyPath(file: string): string {
  const home = os.homedir();
  if (file === home) return '~';
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

// ---------------------------------------------------------------------------
// Direct config writes
// ---------------------------------------------------------------------------

type WriteOutcome = 'written' | 'unchanged' | 'unparseable';

interface ConfigWrite {
  /** Config file the server entry goes into. */
  file: string;
  write(): Promise<WriteOutcome>;
  /** Remove a `fullstory` entry this wizard previously wrote, recognized by
   * its URL pointing at one of our realm endpoints so a user's custom entry
   * is left alone. Used when a packaged plugin supersedes a raw fallback
   * entry from an earlier run. Returns whether it removed one. */
  removeOurs(): Promise<boolean>;
  /** Remove a deprecated `subtext` entry pointing at the legacy Subtext
   * endpoint. Same URL check, so a custom `subtext` server survives. */
  removeLegacy(): Promise<boolean>;
}

function fullstoryUrls(): string[] {
  return [fullstoryMcpUrl('us'), fullstoryMcpUrl('eu')];
}

function legacyUrls(): string[] {
  return [legacySubtextMcpUrl('us'), legacySubtextMcpUrl('eu')];
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge `{ [section]: { fullstory: entry } }` into a JSON config file,
 * creating the file (and parent dirs) if needed. Never clobbers a file it
 * can't parse or merge into: JSONC configs with comments, or files where
 * the root or section isn't an object, fall back to instructions.
 */
function jsonConfigWrite(file: string, section: string, entry: JsonObject): ConfigWrite {
  async function removeEntry(name: string, urls: string[]): Promise<boolean> {
    let config: JsonObject;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!isPlainObject(parsed)) return false;
      config = parsed;
    } catch {
      return false;
    }
    const servers = config[section];
    if (!isPlainObject(servers) || !isPlainObject(servers[name])) return false;
    const { url, httpUrl, serverUrl } = servers[name] as JsonObject;
    const endpoint = [url, httpUrl, serverUrl].find((v): v is string => typeof v === 'string');
    if (!endpoint || !urls.includes(endpoint)) return false;
    delete servers[name];
    await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    return true;
  }

  return {
    file,
    async write() {
      let config: JsonObject = {};
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!isPlainObject(parsed)) return 'unparseable';
        config = parsed;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unparseable';
      }
      if (config[section] != null && !isPlainObject(config[section])) return 'unparseable';
      const servers = (config[section] ??= {}) as JsonObject;
      // Merge on top of an existing entry so user extras (headers, disabled,
      // timeouts…) survive a re-run, but drop competing transport fields we
      // aren't setting, e.g. a deprecated httpUrl next to the new url.
      const current = servers[SERVER_NAME];
      const merged: JsonObject = { ...(isPlainObject(current) ? current : {}), ...entry };
      for (const key of ['url', 'httpUrl', 'serverUrl', 'type', 'transport', 'command', 'args']) {
        if (!(key in entry)) delete merged[key];
      }
      if (JSON.stringify(current) === JSON.stringify(merged)) return 'unchanged';
      servers[SERVER_NAME] = merged;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      return 'written';
    },
    removeOurs: () => removeEntry(SERVER_NAME, fullstoryUrls()),
    removeLegacy: () => removeEntry(LEGACY_SERVER_NAME, legacyUrls()),
  };
}

/** Where `[mcp_servers.<name>]` sits in a TOML file, including any
 * `[mcp_servers.<name>.*]` subtables right after it. */
function findTomlTable(
  text: string,
  name: string,
): { headerStart: number; bodyStart: number; end: number } | null {
  // Line-anchored so the header inside a comment or string doesn't count;
  // tolerates CRLF line endings.
  const headerRe = new RegExp(`^[ \\t]*\\[mcp_servers\\.${name}\\][ \\t]*(?:#.*)?\\r?$`, 'm');
  const match = headerRe.exec(text);
  if (!match) return null;
  const bodyStart = match.index + match[0].length;
  const nextTableRe = /\n[ \t]*\[([^\]]*)\]/g;
  nextTableRe.lastIndex = bodyStart;
  let end = text.length;
  for (let next = nextTableRe.exec(text); next; next = nextTableRe.exec(text)) {
    if (!next[1].trim().startsWith(`mcp_servers.${name}.`)) {
      end = next.index;
      break;
    }
  }
  return { headerStart: match.index, bodyStart, end };
}

const TOML_URL_LINE = /^(\s*url\s*=\s*)"([^"]*)"/m;

/**
 * Codex config is TOML, which we don't parse: append the server table if
 * it isn't there yet. When the table already exists, rewrite just its
 * `url` line so a realm change on a re-run doesn't leave a stale host;
 * a table we can't find the url in falls back to instructions.
 */
function codexConfigWrite(file: string, url: string): ConfigWrite {
  async function read(): Promise<string | null> {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null;
    }
  }

  async function removeTable(name: string, urls: string[]): Promise<boolean> {
    const existing = await read();
    if (!existing) return false;
    const table = findTomlTable(existing, name);
    if (!table) return false;
    const found = TOML_URL_LINE.exec(existing.slice(table.bodyStart, table.end));
    if (!found || !urls.includes(found[2])) return false;
    const before = existing.slice(0, table.headerStart).replace(/\n+$/, '\n');
    const after = existing.slice(table.end).replace(/^\n+/, before ? '\n' : '');
    await fs.writeFile(file, before + after, 'utf8');
    return true;
  }

  return {
    file,
    async write() {
      const existing = await read();
      if (existing === null) return 'unparseable';
      const table = findTomlTable(existing, SERVER_NAME);
      if (table) {
        const body = existing.slice(table.bodyStart, table.end);
        if (!TOML_URL_LINE.test(body)) return 'unparseable';
        const updated = body.replace(TOML_URL_LINE, (_, prefix: string) => `${prefix}"${url}"`);
        if (updated === body) return 'unchanged';
        await fs.writeFile(
          file,
          existing.slice(0, table.bodyStart) + updated + existing.slice(table.end),
          'utf8',
        );
        return 'written';
      }
      const block = `${existing && !existing.endsWith('\n') ? '\n' : ''}${
        existing ? '\n' : ''
      }[mcp_servers.${SERVER_NAME}]\nurl = "${url}"\n`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, existing + block, 'utf8');
      return 'written';
    },
    removeOurs: () => removeTable(SERVER_NAME, fullstoryUrls()),
    removeLegacy: () => removeTable(LEGACY_SERVER_NAME, legacyUrls()),
  };
}

/**
 * The MCP config file each terminal harness reads, in its own format.
 * Project-scoped where the harness supports it (the server rides along with
 * the repo); user-global otherwise. Returns null when there's no file we
 * can safely edit; those harnesses get instructions. Claude Code and
 * Gemini entries are the fallbacks behind their packaged plugin installs.
 */
function configWrite(agentId: string, dir: string, region: Region): ConfigWrite | null {
  const url = fullstoryMcpUrl(region);
  const home = os.homedir();
  switch (agentId) {
    case 'claude-code':
      return jsonConfigWrite(path.join(dir, '.mcp.json'), 'mcpServers', { type: 'http', url });
    case 'gemini':
      // `url` + explicit `type` is the consolidated schema (the old
      // `httpUrl` field is deprecated, kept only as a compat fallback).
      return jsonConfigWrite(path.join(home, '.gemini', 'settings.json'), 'mcpServers', {
        url,
        type: 'http',
      });
    case 'codex':
      return codexConfigWrite(path.join(home, '.codex', 'config.toml'), url);
    default:
      return null;
  }
}

/**
 * Drop the deprecated Subtext MCP entry from this harness's config, if we
 * (or the old wizard) wrote one. Best-effort, never throws.
 */
async function removeLegacyEntry(agentId: string, dir: string, region: Region): Promise<void> {
  const target = configWrite(agentId, dir, region);
  if (!target) return;
  try {
    if (await target.removeLegacy()) {
      p.log.info(
        pc.dim(
          `Removed the deprecated Subtext MCP server from ${prettyPath(target.file)}. The Fullstory MCP replaces it.`,
        ),
      );
    }
  } catch {
    // leaving a stale entry is annoying but not worth failing the step over
  }
}

// ---------------------------------------------------------------------------
// Instruction fallbacks
// ---------------------------------------------------------------------------

function geminiEntry(url: string): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: { url, type: 'http' } } }, null, 2);
}

/** Harness-specific instructions for adding the plugin/server by hand. */
function pluginInstructions(agentId: string, region: Region): string[] {
  const url = fullstoryMcpUrl(region);
  if (region === 'eu') {
    switch (agentId) {
      case 'claude-code':
        return [
          `${EU_PLUGIN_IS_NA_ONLY} Add the EU server to .mcp.json in the project:`,
          ...indent(manualMcpConfig(region)),
          '',
          REMOVE_LEGACY,
        ];
      case 'gemini':
        return [
          `${EU_PLUGIN_IS_NA_ONLY} Add the EU server to ~/.gemini/settings.json:`,
          ...indent(geminiEntry(url)),
          '',
          REMOVE_LEGACY,
        ];
      case 'codex':
        return [
          `${EU_PLUGIN_IS_NA_ONLY} Add the EU server to ~/.codex/config.toml:`,
          `  [mcp_servers.${SERVER_NAME}]`,
          `  url = "${url}"`,
          '',
          REMOVE_LEGACY,
        ];
      default:
        return [
          `${EU_PLUGIN_IS_NA_ONLY} Add an MCP server named '${SERVER_NAME}' in your agent's MCP settings:`,
          ...indent(manualMcpConfig(region)),
          '',
          REMOVE_LEGACY,
        ];
    }
  }
  switch (agentId) {
    case 'claude-code':
      return [
        'In a Claude Code session, run (installs tools + skills), then /mcp to sign in:',
        `  /plugin install ${PLUGIN_SPEC}`,
        '',
        'Prefer a raw MCP server (tools only)? Add this to .mcp.json in the project:',
        ...indent(manualMcpConfig(region)),
        '',
        REMOVE_LEGACY,
      ];
    case 'gemini':
      return [
        'Install the Fullstory extension (bundles the MCP server):',
        `  gemini extensions install ${PLUGIN_REPO_URL}`,
        '',
        'Prefer a raw MCP server? Add this to ~/.gemini/settings.json:',
        ...indent(geminiEntry(url)),
        '',
        REMOVE_LEGACY,
      ];
    case 'codex':
      return [
        'Add the Fullstory MCP server to ~/.codex/config.toml:',
        `  [mcp_servers.${SERVER_NAME}]`,
        `  url = "${url}"`,
        '',
        REMOVE_LEGACY,
      ];
    default:
      return [
        `Add an MCP server named '${SERVER_NAME}' in your agent's MCP settings:`,
        ...indent(manualMcpConfig(region)),
        '',
        REMOVE_LEGACY,
      ];
  }
}

/** Shown when the user took the raw prompt; we don't know their harness. */
function manualChoiceInstructions(region: Region): string[] {
  if (region === 'eu') {
    return [
      `${EU_PLUGIN_IS_NA_ONLY} Add the EU server by hand (tools only):`,
      ...indent(manualMcpConfig(region)),
      '',
      REMOVE_LEGACY,
    ];
  }
  return [
    'Claude Code: run in a session (installs tools + skills), then /mcp to sign in:',
    `  /plugin install ${PLUGIN_SPEC}`,
    '',
    'Cursor: run in the agent pane (installs tools + skills):',
    '  /add-plugin fullstory',
    '',
    'Gemini CLI: install the extension:',
    `  gemini extensions install ${PLUGIN_REPO_URL}`,
    '',
    'Any other MCP-capable agent: add this server config (tools only):',
    ...indent(manualMcpConfig(region)),
    '',
    REMOVE_LEGACY,
  ];
}

// ---------------------------------------------------------------------------
// Packaged plugin installs
// ---------------------------------------------------------------------------

/** Whether `spec` appears in Claude Code's installed_plugins.json, scoped to
 * the user or to the directory being instrumented. Installs are keyed by
 * <plugin>@<marketplace>, the same spec we install. */
async function claudePluginInstalled(spec: string, dir: string): Promise<boolean> {
  try {
    const installed = JSON.parse(
      await fs.readFile(
        path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json'),
        'utf8',
      ),
    ) as { plugins?: Record<string, unknown> };
    const entries = installed.plugins?.[spec];
    if (!Array.isArray(entries)) return false;
    return entries.some(
      (entry) =>
        isPlainObject(entry) &&
        (entry.scope === 'user' ||
          (typeof entry.projectPath === 'string' &&
            path.resolve(entry.projectPath) === path.resolve(dir))),
    );
  } catch {
    return false;
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

interface PackagedPlugin {
  /** Confirm-prompt fragment describing what the install brings. */
  confirmHint: string;
  /** The commands install() runs, for mock-mode display. */
  commands: string[];
  /** Fast local check for an existing install, so re-runs don't fall back
   * into writing a duplicate raw server entry. */
  alreadyInstalled(): Promise<boolean>;
  /** Whether the deprecated Subtext plugin/extension is still installed. */
  legacyInstalled(): Promise<boolean>;
  /** How to remove the deprecated Subtext plugin/extension. */
  legacyRemoveCommand: string;
  install(): Promise<boolean>;
}

/** The scriptable plugin install for this harness, if it has one. */
function packagedPlugin(chosen: DetectedAgent, options: WizardOptions): PackagedPlugin | null {
  const { binaryPath } = chosen;
  if (!binaryPath) return null;
  switch (chosen.definition.id) {
    case 'claude-code':
      return {
        confirmHint: 'session-review tools plus Fullstory skills',
        // claude-plugins-official is built into Claude Code, so there's no
        // marketplace to add first.
        commands: [`claude plugin install ${PLUGIN_SPEC}`],
        alreadyInstalled: () => claudePluginInstalled(PLUGIN_SPEC, options.dir),
        legacyInstalled: () => claudePluginInstalled(LEGACY_PLUGIN_SPEC, options.dir),
        legacyRemoveCommand: `claude plugin uninstall ${LEGACY_PLUGIN_SPEC}`,
        install: async () =>
          (await runTerminalAgent({
            binaryPath,
            args: ['plugin', 'install', PLUGIN_SPEC],
            cwd: options.dir,
            stdout: 'inherit',
          })) === 0,
      };
    case 'gemini':
      return {
        confirmHint: 'installs the Fullstory extension with its MCP server',
        commands: [`gemini extensions install ${PLUGIN_REPO_URL}`],
        alreadyInstalled: () =>
          pathExists(path.join(os.homedir(), '.gemini', 'extensions', 'fullstory')),
        legacyInstalled: () =>
          pathExists(path.join(os.homedir(), '.gemini', 'extensions', 'subtext')),
        legacyRemoveCommand: 'gemini extensions uninstall subtext',
        install: async () =>
          (await runTerminalAgent({
            binaryPath,
            args: ['extensions', 'install', PLUGIN_REPO_URL],
            cwd: options.dir,
            stdout: 'inherit',
          })) === 0,
      };
    default:
      return null;
  }
}

/** The old Subtext plugin bundles the legacy MCP server, so leaving it next to
 * Fullstory means two servers. Uninstalling a user's plugin feels too
 * invasive to do silently, so tell them how. */
async function warnLegacyPlugin(
  plugin: PackagedPlugin,
  agentName: string,
  options: WizardOptions,
): Promise<void> {
  if (options.mock || !(await plugin.legacyInstalled())) return;
  p.log.warn(
    `The deprecated Subtext plugin is still installed in ${agentName}. The Fullstory MCP replaces it; remove it with:\n  ${plugin.legacyRemoveCommand}`,
  );
}

// ---------------------------------------------------------------------------
// The wizard step
// ---------------------------------------------------------------------------

type OnEvent = (event: string, properties?: Record<string, unknown>) => void;

/** Write the raw server entry and report; instructions if the file resists. */
async function applyConfigWrite(
  target: ConfigWrite,
  agentId: string,
  agentName: string,
  region: Region,
  dir: string,
  onEvent: OnEvent,
  method: string,
): Promise<void> {
  const shownPath = prettyPath(target.file);
  let outcome: WriteOutcome;
  try {
    outcome = await target.write();
  } catch {
    outcome = 'unparseable';
  }
  if (outcome === 'unparseable') {
    onEvent('plugin_setup_failed', { agent: agentId });
    p.log.warn(`Could not update ${shownPath}. It may have a format we can't merge safely.`);
    p.note(readableNoteBody(pluginInstructions(agentId, region).join('\n')), 'Add it by hand');
    return;
  }
  onEvent('plugin_setup_completed', { agent: agentId, method });
  p.log.success(
    outcome === 'written'
      ? `Fullstory MCP server added to ${shownPath}. ${agentName} picks it up the next time it starts here.`
      : `Fullstory MCP server already configured in ${shownPath}.`,
  );
  // Only after Fullstory is in place, so a failed write never leaves neither.
  await removeLegacyEntry(agentId, dir, region);
}

/**
 * A working packaged plugin supersedes any raw fallback entry left by an
 * earlier run, Fullstory or legacy Subtext: drop them so the harness doesn't
 * load two servers. Best-effort: only removes entries whose URL is ours.
 */
async function removeSupersededRawEntries(agentId: string, dir: string, region: Region): Promise<void> {
  await removeLegacyEntry(agentId, dir, region);
  // The packaged plugin is NA-only. Never drop an EU raw entry: that URL is
  // the MCP source for an EU org, and the plugin cannot replace it.
  if (region === 'eu') return;
  const target = configWrite(agentId, dir, region);
  if (!target) return;
  try {
    if (await target.removeOurs()) {
      p.log.info(
        pc.dim(
          `Removed the raw MCP server entry from ${prettyPath(target.file)}. The plugin supersedes it.`,
        ),
      );
    }
  } catch {
    // duplicate tools are annoying but not worth failing the step over
  }
}

/**
 * Confirm gate for the plugin prompts. An explicit "No" is a decline, with
 * instructions for later. Ctrl+C / Escape skips the rest of the step
 * with no further output: unlike the wizard's earlier prompts this is
 * not a CancelledError, because by now the install itself has already
 * succeeded and "nothing was changed" / exit 130 would misreport it.
 */
async function confirmOrSkip(
  message: string,
  agentId: string,
  region: Region,
  onEvent: OnEvent,
  laterTitle: string,
): Promise<boolean> {
  const answer = await p.confirm({ message });
  if (p.isCancel(answer)) {
    onEvent('plugin_setup_declined', { agent: agentId, cancelled: true });
    p.log.info(pc.dim('Plugin setup skipped. Run this installer again any time to set it up.'));
    return false;
  }
  if (!answer) {
    onEvent('plugin_setup_declined', { agent: agentId });
    p.note(readableNoteBody(pluginInstructions(agentId, region).join('\n')), laterTitle);
    return false;
  }
  return true;
}

/** Packaged plugin path: install via the harness's own CLI, raw entry on failure. */
async function packagedPluginSetup(
  plugin: PackagedPlugin,
  chosen: DetectedAgent,
  region: Region,
  options: WizardOptions,
  onEvent: OnEvent,
  /** True when consent was already captured earlier (or --yes): proceed
   * through the confirm gates without asking again. */
  autoYes: boolean,
): Promise<void> {
  const agentId = chosen.definition.id;
  const agentName = chosen.definition.name;

  // Check for an existing install before asking anything: a re-run
  // shouldn't prompt for (or count a decline against) a plugin that's
  // already there. Skipped in mock mode, which never reads real state.
  if (!options.mock && (await plugin.alreadyInstalled())) {
    await removeSupersededRawEntries(agentId, options.dir, region);
    await warnLegacyPlugin(plugin, agentName, options);
    onEvent('plugin_setup_completed', { agent: agentId, method: 'already-installed' });
    p.log.success(`Fullstory plugin already installed in ${agentName}.`);
    return;
  }

  // --yes (CI) or consent already captured pre-handoff skips this. --agent
  // merely preselects the harness; it never authorizes changes to the config.
  if (
    !autoYes &&
    !(await confirmOrSkip(
      `Install the Fullstory plugin in ${agentName}? ${pc.dim(`(${plugin.confirmHint})`)}`,
      agentId,
      region,
      onEvent,
      'Install it later',
    ))
  ) {
    return;
  }

  if (options.mock) {
    p.log.info(pc.dim(`Mock mode: would run\n  ${plugin.commands.join('\n  ')}`));
    onEvent('plugin_setup_completed', { agent: agentId, method: 'mock' });
    return;
  }

  p.log.step(`Installing the Fullstory plugin in ${agentName}…`);
  let installed = false;
  try {
    installed = await plugin.install();
  } catch {
    // fall through to the raw MCP server entry
  }
  if (installed) {
    await removeSupersededRawEntries(agentId, options.dir, region);
    await warnLegacyPlugin(plugin, agentName, options);
    onEvent('plugin_setup_completed', { agent: agentId, method: 'plugin-cli' });
    p.log.success(
      `Fullstory plugin installed. It's available in your next ${agentName} session; sign in when prompted.`,
    );
    return;
  }

  p.log.warn('Plugin install failed. A raw MCP server entry (tools only) can be added instead.');
  const target = configWrite(agentId, options.dir, region);
  if (!target) {
    // No writable config for this harness; don't crash on an invariant
    // packagedPlugin() and configWrite() only uphold by convention.
    onEvent('plugin_setup_failed', { agent: agentId });
    p.note(readableNoteBody(pluginInstructions(agentId, region).join('\n')), 'Add it by hand');
    return;
  }
  // The user approved the plugin install, not a config-file edit, so ask
  // again before touching a different file (same auto-yes bypass as above).
  if (
    !autoYes &&
    !(await confirmOrSkip(
      `Add the Fullstory MCP server to ${prettyPath(target.file)} instead?`,
      agentId,
      region,
      onEvent,
      'Add it later',
    ))
  ) {
    return;
  }
  await applyConfigWrite(
    target,
    agentId,
    agentName,
    region,
    options.dir,
    onEvent,
    'config-write-fallback',
  );
  await warnLegacyPlugin(plugin, agentName, options);
}

/**
 * Step 8 of the wizard, after the prompt run: wire the Fullstory MCP into
 * the harness that ran the install, via the packaged plugin where one exists
 * (NA orgs) or a raw MCP server entry otherwise. `region` is the org's
 * resolved realm (from the auth token), not the CLI flag, because the MCP
 * URLs written here must match the org. EU orgs never take the
 * packaged-plugin path: that plugin only ships the NA endpoint, so we write
 * the EU URL as a raw server. Never throws: the install already succeeded,
 * so plugin trouble is reported and the wizard finishes cleanly.
 */
export async function offerPluginSetup(
  chosen: DetectedAgent | typeof MANUAL_CHOICE,
  region: Region,
  options: WizardOptions,
  onEvent: OnEvent,
  /** Consent captured earlier in the flow, so this step doesn't prompt again:
   * `true` proceeds silently, `false` skips with "add it later" instructions,
   * `undefined` asks as usual. --yes always proceeds regardless. */
  preConsent?: boolean,
): Promise<void> {
  const agentId = chosen === MANUAL_CHOICE ? MANUAL_CHOICE : chosen.definition.id;
  onEvent('plugin_setup_offered', { agent: agentId });

  // Consent was already declined earlier: don't set anything up, just leave
  // instructions for doing it later. (Never reached for MANUAL_CHOICE, which
  // isn't passed a preConsent, but handled for completeness.)
  if (preConsent === false) {
    onEvent('plugin_setup_declined', { agent: agentId });
    const lines =
      chosen === MANUAL_CHOICE
        ? manualChoiceInstructions(region)
        : pluginInstructions(agentId, region);
    p.note(readableNoteBody([WHY_PLUGIN, '', ...lines].join('\n')), 'Add review tools later');
    return;
  }
  const autoYes = options.yes || preConsent === true;

  const plugin = chosen === MANUAL_CHOICE ? null : packagedPlugin(chosen, options);
  if (chosen !== MANUAL_CHOICE && plugin) {
    if (region !== 'eu') {
      await packagedPluginSetup(plugin, chosen, region, options, onEvent, autoYes);
      return;
    }
    // The packaged plugin ships the NA server only. If an earlier run (or a
    // manual install) left it in place, it keeps loading the NA endpoint next
    // to the EU one we're about to write: duplicate tools pointed at the
    // wrong realm. We can't uninstall it for the user, so flag it rather than
    // add the EU server silently beside it.
    if (!options.mock && (await plugin.alreadyInstalled())) {
      p.log.warn(
        `The Fullstory plugin is installed in ${chosen.definition.name}, but it only includes the NA MCP server. ` +
          'Remove it so this EU org talks only to the EU server.',
      );
    }
    p.log.info(pc.dim(`${EU_PLUGIN_IS_NA_ONLY} Adding the EU server directly.`));
  }

  const target = chosen === MANUAL_CHOICE ? null : configWrite(agentId, options.dir, region);
  if (chosen === MANUAL_CHOICE || !target) {
    // Manual path, or a harness with no writable config.
    const lines =
      chosen === MANUAL_CHOICE
        ? manualChoiceInstructions(region)
        : pluginInstructions(agentId, region);
    onEvent('plugin_setup_completed', { agent: agentId, method: 'instructions' });
    p.note(
      // The EU instruction builders already open with EU_PLUGIN_IS_NA_ONLY, so
      // don't repeat it as the header; only NA needs the WHY_PLUGIN preamble.
      readableNoteBody(
        region === 'eu' ? lines.join('\n') : [WHY_PLUGIN, '', ...lines].join('\n'),
      ),
      region === 'eu' ? 'Add the EU Fullstory MCP server' : 'Add the Fullstory plugin',
    );
    return;
  }

  const agentName = chosen.definition.name;
  const shownPath = prettyPath(target.file);

  if (
    !autoYes &&
    !(await confirmOrSkip(
      `Add the ${region === 'eu' ? 'EU ' : ''}Fullstory MCP server to ${shownPath}? ${pc.dim(
        `(lets ${agentName} review captured sessions)`,
      )}`,
      agentId,
      region,
      onEvent,
      'Add it later',
    ))
  ) {
    return;
  }

  if (options.mock) {
    p.log.info(pc.dim(`Mock mode: would add the Fullstory MCP server to ${shownPath}.`));
    onEvent('plugin_setup_completed', { agent: agentId, method: 'mock' });
    return;
  }

  await applyConfigWrite(target, agentId, agentName, region, options.dir, onEvent, 'config-write');
  if (plugin) await warnLegacyPlugin(plugin, agentName, options);
}
