---
title: Library, Skills (ramulus-env), MCP e Hooks
description: Organize Instructions reutilizáveis, Skills multiarquivo, Profiles, Suites, servidores MCP e Hooks nativos — preparados de forma limpa por Agent sem alterar diretórios home.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP e Hooks

[English](../../en/guides/library-and-skills.md)

O destino **Library** centraliza todos os ativos reutilizáveis de prompt e integrações de ferramentas compartilhados entre Agents — **Instructions**, **Skills**, **Profiles**, **Suites**, **Servidores MCP**, **Hooks** e o **Native Sync** opcional — e injeta tudo de maneira isolada por sessão em diretórios privados do Host (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## `ramulus-env` sem Instalação vs `ramulus-skills` do Usuário

Todo Agent iniciado no Ramulus ganha consciência de ambiente automaticamente por meio de dois mecanismos de preparação estritamente separados:

1. **Orientação de Ambiente L0 + Roteador de Skills de Sistema `ramulus-env` Sempre Ativo** — Injeta um cabeçalho compacto (`<= 350` tokens) com dados ao vivo do Workspace/repositório e agrupa todas as Skills integradas de capacidades do Ramulus (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui`, etc.) sob uma única Skill de índice `ramulus-env` (`O(1)` de custo no prompt e zero poluição no seletor de comandos `/`).
2. **Roteador Opcional `ramulus-skills` do Usuário** — Mantém suas Skills pessoais e de equipe separadas das Skills integradas, impedindo que as capacidades do Ramulus ocupem espaço das suas Skills customizadas (por exemplo, dentro do limite de descrição de 1024 bytes do Codex).

## Criando Skills Autocontidas

Uma Skill do Ramulus é uma pasta portável contendo um arquivo de entrada `SKILL.md` e arquivos opcionais em `references/*.md`:

```text
my-review-skill/
├── SKILL.md           # Descrição de acionamento, regras de fluxo e referências
└── references/
    └── checklist.md   # Carregado progressivamente sob demanda
```

Cada adaptador informa honestamente seu modo de entrega (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback` ou `builtin`). Você também pode gerenciar Skills e estratégias de link/cópia pela CLI:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Servidores MCP Unificados e Roteador MCP

Registre servidores MCP stdio, Streamable HTTP ou SSE legado uma única vez na Library e vincule credenciais do Vault por ID para que nenhum token fique em arquivos de configuração em texto claro:

```sh
# Adicionar um servidor MCP HTTP ou stdio com escopo para agents específicos
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Ativar o Roteador MCP (conexão sob demanda ou modo de código)
pnpm ramulus library mcp router --on --code-mode
```

## Hooks Nativos e Native Sync Opcional

- **Hooks Nativos**: Anexe hooks de comando (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) mapeados para o motor nativo de hooks de cada Agent suportado (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). A governança de execução de hooks permanece exclusivamente humana sob autoridade do Host.
- **Native Sync Opcional**: Por padrão, o Ramulus nunca escreve em `~/.claude`, `~/.codex` ou `~/.agents`. Se você quiser espelhar seus servidores MCP, Skills ou Instructions da Library de volta para suas CLIs autônomas no terminal, ative o **Native Sync** explicitamente na Library — com prévia WYSIWYG e reversão limpa (`--put-back`).
- **Profiles e Suites**: Empacote Instructions, Skills, servidores MCP e prompts iniciais em **Profiles** e **Suites** compartilháveis (exportáveis como pacotes portáveis com `ramulus library project export`).
