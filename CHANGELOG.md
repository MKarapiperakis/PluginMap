# Changelog

## Unreleased

- Scanner: hook matchers link to MCP servers, manifest paths can name single files, linked (symlinked) skill folders are found, `/name` links to skills, and paths such as `.claude/hooks/x.js` and `../../x.md` are recognised.
- Scanner: no more false or repeated "does not exist" warnings for plugin paths, ordinary docs are not listed as commands, an unknown `plugin:` prefix no longer matches another plugin, and invalid `settings.json` is reported.
- Graph and report: fixed stray "null" and "[object HTMLElement]" text in the details panel, and the "Declared" filter no longer hides plugin membership.
- Double-click opens files in "Neighbours only" mode, images and other binary files can be opened, and the graph refreshes when any linked file or folder is added or removed.

## 0.1.0

- First version: scanner for plugins, `.claude` folders, skills, agents, commands, hooks, MCP servers and rules.
- Six graph views (Network, Hierarchy, Lanes, Clusters, Radial, Matrix), details panel, search, filters and focus mode.
- Sidebar tree with *Uses* / *Used by*.
- Problems panel diagnostics, live refresh, PNG and Mermaid export.
