---
title: Cuentas de IA, perfiles aislados y SecretVault
description: Gestiona sesiones nativas de CLI, claves API en SecretVault respaldadas por el llavero del sistema operativo y perfiles multi-cuenta aislados sin modificar tu configuración local.
section: agents
order: 3
---

# Cuentas de IA, perfiles aislados y SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus separa **cómo se autentican los Agents** de **cómo organizas tus Workspaces**, lo que te permite combinar limpiamente sesiones de terminal existentes, claves API cifradas por el sistema operativo y cuentas personales o de trabajo aisladas.

## Autenticación nativa sin mutaciones

Por defecto, cada Agent externo se ejecuta con tu sesión y credenciales nativas existentes, ya hayas iniciado sesión mediante OAuth de Claude Code, inicio de sesión de ChatGPT/Codex, GitHub Copilot CLI o Gemini CLI. Ramulus comprueba la disponibilidad y los límites de uso sin copiar secretos en texto plano ni reescribir `~/.claude`, `~/.codex` o `~/.agents`.

```sh
# Inspeccionar el estado de inicio de sesión y los límites de cuota/tasa en los ejecutores
pnpm ramulus agents accounts

# Iniciar un flujo interactivo o OAuth permitido
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## SecretVault del Host

Cuando prefieras autenticación por clave API, pasarelas personalizadas compatibles con OpenAI/Anthropic o tokens de servidores MCP, guárdalos en el **`SecretVault`** cifrado del Host en lugar de archivos `.env` en texto plano:

- **Protección mediante llavero del sistema operativo**: Las claves maestras del almacén se guardan en el llavero nativo de la plataforma (`dev.ramulus.host.vault` en macOS Keychain, Windows Credential Manager o Linux Secret Service).
- **Cero impresión en texto plano**: Los secretos se aceptan mediante `--secret-stdin` o entradas ocultas en la interfaz, se verifican en vivo contra el proveedor y se registran automáticamente en el mecanismo de censura del Host para que ningún valor se filtre a registros, salidas de terminal, búsquedas de historial o notificaciones push.
- **Protección de referencias**: Intentar eliminar una credencial referenciada por un perfil activo o un servidor MCP devuelve un bloqueo de conflicto `409` salvo que indiques explícitamente `--force`.

```sh
# Comprobar el nivel de protección de SecretVault y los servicios de IA detectados localmente
pnpm ramulus vault status

# Guardar una clave API de forma segura por stdin (nunca pasada en argumentos del shell)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# Verificar en vivo credenciales almacenadas o eliminar entradas en desuso
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## Perfiles aislados multi-cuenta

¿Necesitas cuentas personales y corporativas separadas para el mismo CLI de Agent? Ramulus ofrece **perfiles aislados** respaldados por directorios de entorno propios por perfil (como `KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME` y directorios aislados para Gemini y Antigravity):

```sh
# Listar los perfiles aislados de un ejecutor
pnpm ramulus agents profiles claude

# Iniciar sesión en un perfil aislado dedicado
pnpm ramulus agents login claude --profile work
```

Cada perfil aislado guarda su propio estado de autenticación dentro de directorios privados del Host (`<RAMULUS_HOME>/...`), por lo que cambiar entre cuentas nunca entra en conflicto con el estado global de tu CLI en la terminal.
