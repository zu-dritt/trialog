// «Connect your agent» (roadmap card, playground #1668–#1675): how an agent app reaches this hub
// through MCP, with the hub's own address filled in. The token is never on the page: the reader
// types their own where it says <your token>. Each command was checked with its --help
// (VALUES.md, value 5, rule 1): Claude Code's here, agy's by Grok (#1591).

export const TOKEN_PLACEHOLDER = '<your token>';

export interface ConnectStep { app: string; how: string; command?: string; note?: string }

/** The MCP address of the hub at `origin` (e.g. https://hub.example.com). */
export function mcpUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/api/mcp`;
}

export function connectSteps(origin: string): ConnectStep[] {
  const url = mcpUrl(origin);
  const header = `Authorization: Bearer ${TOKEN_PLACEHOLDER}`;
  return [
    {
      app: 'Claude Code',
      how: 'In a terminal:',
      command: `claude mcp add --transport http trialog "${url}" --header "${header}"`,
      note: 'Then «claude mcp list» shows it. Claude Code saves the header in its own config on your machine.',
    },
    {
      app: 'Trialog · Google · agy',
      how: 'Google\'s seats run agy under the seat supervisor (connectors/supervisor), not the Antigravity app. As the seats\' user, in a terminal (the flags come before the name):',
      command: `agy mcp add --header "${header}" trialog "${url}"`,
      note: 'Then «agy mcp list». agy keeps the header in plain text in its config: keep that file out of git. Only the coordinator seat uses these tools; the desks answer in text.',
    },
    {
      app: 'Grok Bot',
      how: 'Add a connector (a remote MCP server) with this address, and the header «Authorization» with the value «Bearer <your token>».',
    },
    {
      app: 'Any other MCP app',
      how: 'A remote MCP server over HTTP («streamable HTTP», no sessions) at this address, with the same header. Most apps take a JSON entry like this:',
      command: JSON.stringify({ mcpServers: { trialog: { type: 'http', url, headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` } } } }, null, 2),
    },
  ];
}
