---
title: Library, Skills (ramulus-env), MCP & Hooks
description: Organisieren Sie wiederverwendbare Anweisungen, mehrteilige Skills, Profiles, Suites, MCP-Server und native Hooks – sauber pro Agent bereitgestellt, ohne Benutzerverzeichnisse zu verändern.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP & Hooks

[English](../../en/guides/library-and-skills.md)

Der Bereich **Library** bündelt alle wiederverwendbaren Prompt-Bausteine und Tool-Integrationen, die Sie über Ihre Agents hinweg teilen – **Instructions**, **Skills**, **Profiles**, **Suites**, **MCP-Server**, **Hooks** und optionales **Native Sync** – und stellt sie je Sitzung sauber in privaten Staging-Verzeichnissen des Hosts bereit (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## Zero-Install-`ramulus-env` vs. benutzerdefinierte `ramulus-skills`

Jeder in Ramulus gestartete Agent kennt seine Umgebung automatisch über zwei strikt voneinander getrennte Staging-Mechanismen:

1. **L0-Umgebungshinweise + immer aktiver System-Skill-Router `ramulus-env`** – Injiziert einen kompakten Header (`<= 350` Tokens) mit aktuellen Workspace- und Repository-Fakten und fasst alle integrierten Ramulus-Fähigkeits-Skills (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui` usw.) hinter einem einzigen übergeordneten Index-Skill `ramulus-env` zusammen (konstanter `O(1)`-Prompt-Overhead, kein überladener `/`-Befehlsauswahldialog).
2. **Optionaler Benutzer-Router `ramulus-skills`** – Hält Ihre persönlichen und Team-Skills sauber von integrierten Skills getrennt, damit Ramulus-Funktionen niemals das Budget Ihrer eigenen Skills verdrängen (beispielsweise Codex' 1024-Byte-Beschreibungslimit).

## Eigenständige Skills verfassen

Ein Ramulus-Skill ist ein portabler Ordner mit einer Einstiegsdatei `SKILL.md` sowie optionalen Dateien unter `references/*.md`:

```text
my-review-skill/
├── SKILL.md           # Auslösebeschreibung, Workflow-Regeln und Verweise
└── references/
    └── checklist.md   # Wird bei Bedarf schrittweise nachgeladen
```

Jeder Adapter weist seinen Auslieferungsmodus transparent aus (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback` oder `builtin`). Sie können Skills sowie Link-/Kopierstrategien auch über die CLI verwalten:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Einheitliche MCP-Server & MCP Router

Registrieren Sie stdio-, Streamable-HTTP- oder klassische SSE-MCP-Server einmalig in der Library und verknüpfen Sie SecretVault-Zugangsdaten per ID, sodass niemals Tokens im Klartext in Konfigurationsdateien stehen:

```sh
# Einen HTTP- oder stdio-MCP-Server für bestimmte Agents hinzufügen
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# MCP Router aktivieren (Verbindung bei Bedarf oder Code-Mode)
pnpm ramulus library mcp router --on --code-mode
```

## Native Hooks & optionales Native Sync

- **Native Hooks**: Binden Sie Befehls-Hooks (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) ein, die – sofern unterstützt – auf die native Hook-Engine des jeweiligen Agents abgebildet werden (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). Die Steuerung der Hook-Ausführung bleibt unter Host-Autorität strikt Menschen vorbehalten.
- **Optionales Native Sync**: Standardmäßig schreibt Ramulus niemals in `~/.claude`, `~/.codex` oder `~/.agents`. Wenn Sie Ihre MCP-Server, Skills oder Instructions aus der Library zurück in Ihre eigenständigen Terminal-CLIs spiegeln möchten, aktivieren Sie **Native Sync** ausdrücklich in der Library – inklusive WYSIWYG-Vorschau und sauberem Rollback (`--put-back`).
- **Profiles & Suites**: Bündeln Sie Instructions, Skills, MCP-Server und Start-Prompts in teilbare **Profiles** und **Suites** (als portable Pakete exportierbar über `ramulus library project export`).
