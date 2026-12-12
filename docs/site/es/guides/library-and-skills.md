---
title: Library, Skills (ramulus-env), MCP y Hooks
description: Organiza instrucciones reutilizables, Skills multiarchivo, Profiles, Suites, servidores MCP y Hooks nativos preparados limpiamente por Agent sin modificar tus directorios locales.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP y Hooks

[English](../../en/guides/library-and-skills.md)

El destino **Library** centraliza todos los recursos reutilizables de prompts e integraciones de herramientas que compartes entre Agents —**Instructions**, **Skills**, **Profiles**, **Suites**, **servidores MCP**, **Hooks** y **Native Sync** opcional— y los inyecta limpiamente por sesión dentro de directorios de preparación privados del Host (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## `ramulus-env` sin instalación frente a `ramulus-skills` del usuario

Todo Agent iniciado dentro de Ramulus adquiere conciencia del entorno automáticamente mediante dos mecanismos de preparación estrictamente separados:

1. **Guía de entorno L0 + enrutador de Skills del sistema `ramulus-env` siempre activo** — Inyecta un encabezado compacto (`<= 350` tokens) con datos en vivo del Workspace y repositorio, y agrupa todas las Skills de capacidades integradas de Ramulus (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui`, etc.) detrás de una única Skill índice superior `ramulus-env` (sobrecarga de prompt `O(1)`, sin ensuciar el selector de comandos `/`).
2. **Enrutador opcional de usuario `ramulus-skills`** — Mantiene tus Skills personales y de equipo claramente separadas de las integradas para que las capacidades de Ramulus nunca desplacen a tus Skills personalizadas (por ejemplo, dentro del límite de 1024 bytes de descripción de Codex).

## Creación de Skills autocontenidas

Una Skill de Ramulus es una carpeta portátil que contiene un archivo de entrada `SKILL.md` y archivos opcionales `references/*.md`:

```text
my-review-skill/
├── SKILL.md           # Descripción de activación, reglas de flujo y referencias
└── references/
    └── checklist.md   # Cargado de forma progresiva bajo demanda
```

Cada adaptador informa con transparencia su modo de entrega (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback` o `builtin`). También puedes gestionar Skills y estrategias de enlace o copia desde el CLI:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Servidores MCP unificados y MCP Router

Registra una sola vez servidores MCP stdio, Streamable HTTP o SSE heredados en Library y vincula credenciales de SecretVault por ID para que los tokens nunca queden en archivos de configuración en texto plano:

```sh
# Añadir un servidor MCP HTTP o stdio acotado a Agents específicos
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Activar o desactivar MCP Router (conexión bajo demanda o code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## Hooks nativos y Native Sync opcional

- **Hooks nativos**: Asocia hooks de comando (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) traducidos al motor nativo de hooks de cada Agent compatible (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). La gobernanza de ejecución de hooks permanece estrictamente en manos humanas bajo la autoridad del Host.
- **Native Sync opcional**: Por defecto, Ramulus nunca escribe en `~/.claude`, `~/.codex` ni `~/.agents`. Si deseas reflejar tus servidores MCP, Skills o instrucciones de Library hacia tus CLIs independientes en la terminal, activa **Native Sync** explícitamente en Library; ofrece vista previa WYSIWYG y reversión limpia (`--put-back`).
- **Profiles y Suites**: Agrupa instrucciones, Skills, servidores MCP y prompts iniciales en **Profiles** y **Suites** compartibles (exportables como paquetes portátiles mediante `ramulus library project export`).
