# PluginMap

See how the pieces of a Claude Code plugin connect: skills, agents, slash commands, hooks, MCP and LSP servers, workflows, monitors, output styles, `CLAUDE.md` rules and the files they point to.

PluginMap scans your workspace, works out who refers to whom, and draws it in seven views. It refreshes as you edit, and reports broken references in the Problems panel.

![Radial view of a demo project, with its skills, agents, commands and hooks around the centre](media/screenshots/vscode-radial.png)

## Views

| View | Best for |
|---|---|
| **Network** | The overall shape: clusters and hubs |
| **Hierarchy** | A top-down tree starting from each plugin |
| **Lanes** | One column per kind (commands → agents → skills → …) |
| **Clusters** | Each plugin drawn as a box around its components |
| **Radial** | The most connected components in the middle |
| **Matrix** | A grid of who refers to whom; click a cell to jump to the line |
| **Explore** | Pick one component and see only its connections as a Mermaid diagram. Click a box to continue from there |

Click a node to see its details, what it uses and what uses it. Double-click to open the file. "Neighbours only" hides everything more than *n* steps away. You can also save a PNG or open the graph as a Mermaid diagram.

**Explore** shows one component with everything it uses and everything that uses it:

![Explore view of the code-reviewer agent and its connections](media/screenshots/vscode-explore.png)

**Neighbours only** narrows the graph to the selected component. Raise the depth to see further:

| Depth 1 | Depth 2 |
|---|---|
| ![The build command and its direct connections](media/screenshots/vscode-neighbours-depth-1.png) | ![The build command and everything within two steps](media/screenshots/vscode-neighbours-depth-2.png) |

The **PluginMap** sidebar lists every plugin's components, each with *Uses* and *Used by* lists.

## Interactive report in your browser

Right-click any folder in the Explorer and choose **Open Interactive Report in Browser**. PluginMap starts a private server on `127.0.0.1` and opens a larger report built with [Apache ECharts](https://echarts.apache.org), [3d-force-graph](https://github.com/vasturiano/3d-force-graph) and [Mermaid](https://mermaid.js.org):

| Tab | |
|---|---|
| **Overview** | Counts (including skills and agents nothing refers to), a breakdown by kind, connections by type, the most connected components and all problems |
| **Explore** | Pick one component and see only its connections as a Mermaid diagram. Choose the direction and how many steps to follow, click a box to continue from there, or copy the Mermaid text |
| **Network** | Force-directed graph; the legend hides kinds |
| **Circle** | Components grouped by kind around a circle |
| **Flow** | A Sankey diagram from rules and commands → agents → skills → servers, tools and files |
| **Sunburst** | Plugin → kind → component, sized by how connected each one is |
| **3D** | A rotating 3D graph with particles showing each connection's direction |
| **Connections** | A sortable, searchable table with the evidence and the line it came from |

**Overview**

![Report overview with counts, charts and the most connected components](media/screenshots/report-overview.png)

**Flow**, with one agent highlighted

![Flow diagram highlighting what the code-reviewer agent connects to](media/screenshots/report-flow.png)

The report updates while you edit, and **Open in VS Code** jumps to the file. The server only answers on 127.0.0.1, and only to URLs that carry a random token. It will only open files that are part of the graph. Stop it with **PluginMap: Stop Report Server**.

**Export Interactive Report as HTML File** (also in the folder's right-click menu) saves the same report as one self-contained file you can share. It works offline, and its links open files with a `vscode://` link.

## What it finds

| Where | Connection |
|---|---|
| Agent frontmatter `skills:` | agent → skill (declared) |
| `tools:` / `allowed-tools:` | → built-in tool or MCP server (declared) |
| `agent:` frontmatter | → agent (declared) |
| Hook `matcher` | hook → tool or MCP server (declared) |
| Monitor `"when": "on-skill-invoke:name"` | monitor → skill (declared) |
| `dependencies` in `plugin.json` | plugin → plugin, external when it is not in your workspace (declared) |
| `subagent_type: "name"` | → agent (link) |
| `/name`, `/folder:name` and `/plugin:name` | → command, or a skill or workflow if no command has that name (link) |
| `[text](path)`, `@path` imports, `${CLAUDE_PLUGIN_ROOT}/…`, relative paths that exist | → file, script or component (link) |
| `mcp__server__tool` in text | → MCP server (mention) |
| A skill or agent's name in plain text | → skill or agent (mention) |
| `other-plugin:name` in any of these places | → external component, when that plugin is not in your workspace |

Lines are **solid** when declared, **dashed** for explicit links and **dotted** for names mentioned in text. Mentions are a best guess: one-word names such as `review` only count when the same line also says "skill" or "agent".

**External** components are drawn faded with a dashed outline. PluginMap cannot see the other plugin, so it cannot tell whether the name is right. In plain text, the same line must also say "skill" or "agent".

### Problems it reports

- Unknown skills, agents or MCP servers in frontmatter
- Names from plugins outside the workspace, in frontmatter or `subagent_type` (as information)
- Broken links, `@imports` and `${CLAUDE_PLUGIN_ROOT}` paths
- Invalid YAML frontmatter or JSON config
- A `CLAUDE.md` at a plugin's root, which Claude Code does not load
- Files in a default folder such as `commands/` that Claude Code ignores, because `plugin.json` names another place (as information)
- Skills and agents without a `description`, and skill names that differ from their folder
- Skills and agents nothing refers to (as information, and only with `pluginmap.reportOrphans` on, since Claude can still pick them on its own)

## Where it looks

- Plugins: any folder with `.claude-plugin/plugin.json`, including its `rules/` folder, and custom paths or inline definitions in the manifest:
  - skills, agents, commands, hooks and MCP servers
  - LSP servers: `.lsp.json` and `lspServers`
  - output styles: `output-styles/` and `outputStyles`
  - workflows: `workflows/*.js` and `workflows`
  - monitors: `monitors/monitors.json` and `experimental.monitors`
- Project config: `.claude/` (skills, agents, commands, rules, `settings.json` hooks) plus `CLAUDE.md` and `.mcp.json`
- Loose `SKILL.md` files and `agents/` folders
- Optionally your personal `~/.claude` (setting `pluginmap.includeUserConfig`)

## Settings

| Setting | Default | |
|---|---|---|
| `pluginmap.includeUserConfig` | `false` | Also scan `~/.claude` |
| `pluginmap.detectMentions` | `true` | Find names mentioned in plain text |
| `pluginmap.reportOrphans` | `false` | Report unreferenced skills and agents |
| `pluginmap.maxDepth` | `8` | How deep to search for plugins |
| `pluginmap.ignoreFolders` | `node_modules`, `.git`, … | Folders to skip |

## Development

```sh
npm install
npm test          # compiles and runs the scanner tests
```

Press **F5** in VS Code to start a development window, then open a folder that contains your own plugin or `.claude` setup. To see a small example, open [examples/demo-workspace](examples/demo-workspace/README.md).

`npm run package` builds a `.vsix` you can install with *Extensions: Install from VSIX…*.
