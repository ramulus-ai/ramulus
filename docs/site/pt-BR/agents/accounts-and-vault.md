---
title: Contas de IA, Perfis Isolados e SecretVault
description: Gerencie logins nativos de CLI, chaves de API no SecretVault protegido pelo Keychain do sistema e perfis multi-conta isolados sem alterar configurações da pasta home do usuário.
section: agents
order: 3
---

# Contas de IA, Perfis Isolados e SecretVault

[English](../../en/agents/accounts-and-vault.md)

O Ramulus separa **como os Agents se autenticam** de **como seus Workspaces são organizados**, permitindo combinar logins existentes de terminal, chaves de API criptografadas pelo sistema operacional e contas isoladas de trabalho e uso pessoal de forma limpa.

## Autenticação Nativa Sem Mutação

Por padrão, todo Agent externo executa com a sua sessão e credenciais nativas já existentes — seja login via OAuth do Claude Code, ChatGPT/Codex, GitHub Copilot CLI ou Gemini CLI. O Ramulus verifica prontidão e limites de taxa sem copiar segredos em texto claro nem reescrever `~/.claude`, `~/.codex` ou `~/.agents`.

```sh
# Inspecionar status de login e saúde de cota/rate-limit entre executores
pnpm ramulus agents accounts

# Iniciar um fluxo interativo de login ou OAuth permitido
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## SecretVault do Host

Quando você prefere autenticação por chave de API, gateways personalizados compatíveis com OpenAI/Anthropic ou tokens de servidores MCP, armazene-os no **`SecretVault`** criptografado do Host em vez de arquivos `.env` em texto claro:

- **Proteção via Keychain do sistema operacional**: As chaves mestras do cofre ficam armazenadas no cofre nativo da plataforma (`dev.ramulus.host.vault` no Keychain do macOS, Gerenciador de Credenciais do Windows ou Secret Service do Linux).
- **Zero impressão em texto claro**: Os segredos são recebidos via `--secret-stdin` ou campos mascarados na interface, validados ao vivo contra o provedor e registrados automaticamente no redator de segredos do Host para que os valores nunca vazem em logs, saídas de terminal, buscas no histórico ou notificações push.
- **Proteção contra remoção em uso**: Remover uma credencial referenciada por um Perfil ativo ou servidor MCP retorna uma trava de conflito `409`, a menos que você informe explicitamente `--force`.

```sh
# Verificar o nível de proteção do SecretVault e serviços de IA descobertos localmente
pnpm ramulus vault status

# Armazenar uma chave de API com segurança via stdin (nunca passada em argumentos de shell)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# Verificar ao vivo credenciais armazenadas ou remover entradas sem uso
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## Perfis Multi-Conta Isolados

Precisa manter contas pessoais e corporativas separadas para a mesma CLI de Agent? O Ramulus oferece **Perfis isolados** sustentados por raízes de ambiente dedicadas por perfil (como `KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME` e homes isolados para Gemini/Antigravity):

```sh
# Listar perfis isolados de um executor
pnpm ramulus agents profiles claude

# Fazer login em um perfil isolado dedicado
pnpm ramulus agents login claude --profile work
```

Cada perfil isolado armazena seu próprio estado de autenticação dentro de diretórios privados do Host (`<RAMULUS_HOME>/...`), garantindo que alternar entre contas nunca colida com o estado global das CLIs no seu terminal.
