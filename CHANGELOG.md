# Changelog

## 0.4.0

- Scanner: links that start with `${CLAUDE_PLUGIN_ROOT}` or `${CLAUDE_SKILL_DIR}` are resolved instead of reported as broken.
- Scanner: large workspaces scan about ten times faster.
- Graph, sidebar and report: **LSP servers**, **output styles**, **workflows** and **monitors** are shown, as are commands written inside `plugin.json`. Plugins are connected to the plugins they depend on.
- Scanner: paths in `plugin.json` replace the default folder, as in Claude Code, and a note says when files are ignored because of this. Paths that do not exist are reported.
- Skills and agents that nothing refers to are no longer reported by default. The report's Overview shows how many there are, and `pluginmap.reportOrphans` turns the notes back on.
- New warning for a `CLAUDE.md` at a plugin's root, which Claude Code does not load.
- Scanner: hook `args`, lists that mix paths and objects in `hooks` and `mcpServers`, MCP bundles (`.mcpb`) and plugin agents in subfolders (`plugin:folder:name`) are recognised.
- Scanner: a name with a double colon gets a "Did you mean" hint, and invalid frontmatter is reported once.
- Scanner: no more false warnings for placeholder links such as `[Title](URL)`, paths such as `run-<name>.sh`, file names with brackets, code blocks that contain other code blocks, and the name of a skill at a plugin's root.

## 0.3.1

- Scanner: Markdown files in a plugin's `rules/` folder are now shown as rules, with their connections. Before, only `.claude/rules/` was read.

## 0.3.0

- Graph and report: skills, agents and commands from a plugin outside the workspace, such as `ecc:security-reviewer`, are shown as **External** components.
- Scanner: such names in `skills:`, `agent:` and `subagent_type` are now a note instead of an error or warning. A wrong name in a plugin that is in the workspace is still reported.

## 0.2.0

- Graph and report: new **Explore** tab that shows the connections of one chosen component as a Mermaid diagram.
- Scanner: hook matchers link to MCP servers, manifest paths can name single files, linked (symlinked) skill folders are found, `/name` links to skills, and paths such as `.claude/hooks/x.js` and `../../x.md` are recognised.
- Scanner: no more false or repeated "does not exist" warnings for plugin paths, ordinary docs are not listed as commands, an unknown `plugin:` prefix no longer matches another plugin, and invalid `settings.json` is reported.
- Graph and report: fixed stray "null" and "[object HTMLElement]" text in the details panel, and the "Declared" filter no longer hides plugin membership.
- Double-click opens files in "Neighbours only" mode, images and other binary files can be opened, and the graph refreshes when any linked file or folder is added or removed.
- Scanner: hook paths such as `"$CLAUDE_PROJECT_DIR"/x.sh`, `/name` before a full stop and `@.claude/…` imports are found, and MCP tools link to the plugin they name.
- Scanner: commands in subfolders are named `folder:command`, as in Claude Code, and loose files belong to the nearest project.
- Scanner: no more false warnings for `@example.com`, package names and links in inline code. Empty frontmatter and a byte order mark in `plugin.json` are accepted.
- Report: hovering in the Network tab no longer opens a text box, reports opened together share one server, and the page catches up after losing its connection.

## 0.1.0

- First version: scanner for plugins, `.claude` folders, skills, agents, commands, hooks, MCP servers and rules.
- Six graph views (Network, Hierarchy, Lanes, Clusters, Radial, Matrix), details panel, search, filters and focus mode.
- Sidebar tree with *Uses* / *Used by*.
- Problems panel diagnostics, live refresh, PNG and Mermaid export.
