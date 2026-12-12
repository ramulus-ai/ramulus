---
title: Library, Skill (ramulus-env), MCP и хуки
description: Организуйте переиспользуемые инструкции, многофайловые Skill, профили, наборы Suites, серверы MCP и нативные хуки — с чистой изоляцией по каждому Agent без изменения домашних каталогов.
section: guides
order: 3
---

# Library, Skill (`ramulus-env`), MCP и хуки

[English](../../en/guides/library-and-skills.md)

Раздел **Library** объединяет все переиспользуемые промпт-ресурсы и интеграции инструментов, общие для ваших Agent — **Instructions**, **Skills**, **Profiles**, **Suites**, **серверы MCP**, **Hooks** и опциональный **Native Sync** — и чисто подготавливает их для каждой сессии внутри приватных каталогов Host (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## `ramulus-env` без установки vs пользовательский `ramulus-skills`

Каждый Agent, запущенный в Ramulus, автоматически получает представление о среде через два строго разделённых механизма:

1. **L0-ориентация в среде + всегда активный системный роутер `ramulus-env`** — внедряет компактный заголовок (`<= 350` токенов) с живыми фактами о Workspace и репозитории и сворачивает все встроенные Skill возможностей Ramulus (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui` и др.) за единым верхнеуровневым индексным Skill `ramulus-env` (`O(1)` накладных расходов в промпте и никакого засорения списка `/` команд).
2. **Опциональный пользовательский роутер `ramulus-skills`** — строго отделяет ваши личные и командные Skill от встроенных, чтобы возможности Ramulus не вытесняли пользовательские Skill (например, в рамках лимита описаний Codex в 1024 байта).

## Создание автономных Skill

Ramulus Skill — это переносимая папка с входным файлом `SKILL.md` и опциональными справочными файлами `references/*.md`:

```text
my-review-skill/
├── SKILL.md           # Описание триггеров, правила процесса и указатели
└── references/
    └── checklist.md   # Загружается постепенно по мере необходимости
```

Каждый адаптер честно сообщает способ доставки (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback` или `builtin`). Вы также можете управлять Skill и стратегией ссылок/копирования через CLI:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Единые серверы MCP и MCP Router

Зарегистрируйте stdio-, Streamable HTTP- или устаревшие SSE-серверы MCP один раз в Library и привяжите учётные данные из Vault по ID, чтобы токены никогда не лежали в открытом виде в файлах конфигурации:

```sh
# Добавить HTTP- или stdio-сервер MCP для выбранных агентов
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Включить MCP Router (подключение по требованию или code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## Нативные хуки и опциональный Native Sync

- **Нативные хуки**: подключайте командные хуки (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`), отображаемые на нативный движок хуков каждого поддерживаемого Agent (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). Управление выполнением хуков остаётся исключительно за человеком под контролем Host.
- **Опциональный Native Sync**: по умолчанию Ramulus никогда не записывает в `~/.claude`, `~/.codex` или `~/.agents`. Если вы хотите зеркалировать серверы MCP, Skill или Instructions из Library обратно в автономные терминальные CLI, включите **Native Sync** явно в Library — поддерживаются WYSIWYG-предпросмотр и чистый откат (`--put-back`).
- **Profiles и Suites**: упаковывайте Instructions, Skill, серверы MCP и стартовые промпты в переносимые **Profiles** и **Suites** (экспортируются как единые пакеты командой `ramulus library project export`).
