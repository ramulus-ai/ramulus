---
title: KI-Konten, isolierte Profile & SecretVault
description: Verwalten Sie native CLI-Logins, durch den OS-Schlüsselbund geschützte SecretVault-API-Schlüssel und isolierte Multi-Account-Agent-Profile ohne Eingriff in Ihre Benutzerkonfiguration.
section: agents
order: 3
---

# KI-Konten, isolierte Profile & SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus trennt sauber **wie sich Agents authentifizieren** davon, **wie Ihre Workspaces organisiert sind** – so kombinieren Sie bestehende Terminal-Logins, vom Betriebssystem verschlüsselte API-Schlüssel und isolierte Arbeits- und Privatkonten ohne Reibung.

## Native Authentifizierung ohne Dateiänderungen

Standardmäßig läuft jeder externe Agent mit Ihrer vorhandenen nativen Sitzung und Ihren gespeicherten Zugangsdaten – ob über Claude-Code-OAuth, ChatGPT/Codex-Login, GitHub Copilot CLI oder Gemini CLI. Ramulus prüft Einsatzbereitschaft und Rate-Limits, ohne Klartext-Geheimnisse zu kopieren oder `~/.claude`, `~/.codex` bzw. `~/.agents` umzuschreiben.

```sh
# Anmeldestatus sowie Kontingent- und Rate-Limit-Status aller Executoren prüfen
pnpm ramulus agents accounts

# Freigegebenen interaktiven Login- oder OAuth-Ablauf starten
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host-SecretVault

Wenn Sie API-Schlüssel, eigene OpenAI-/Anthropic-kompatible Gateways oder MCP-Server-Tokens bevorzugen, speichern Sie diese im verschlüsselten **`SecretVault`** des Hosts statt in unverschlüsselten `.env`-Dateien:

- **Schutz über den OS-Schlüsselbund**: Die Master-Schlüssel des Vaults liegen im nativen Schlüsselbund des Betriebssystems (`dev.ramulus.host.vault` in der macOS-Schlüsselbundverwaltung, im Windows Credential Manager oder im Linux Secret Service).
- **Keine Klartext-Ausgabe**: Geheimnisse werden per `--secret-stdin` oder maskierte UI-Felder entgegengenommen, live beim Anbieter verifiziert und automatisch beim Redactor des Hosts registriert, sodass keine Werte in Logs, Terminalausgaben, Suchindizes oder Push-Benachrichtigungen gelangen.
- **Referenzschutz**: Das Löschen von Zugangsdaten, die noch von einem aktiven Profile oder MCP-Server genutzt werden, wird mit einem `409`-Konflikt blockiert, sofern Sie nicht ausdrücklich `--force` angeben.

```sh
# Schutzstufe des SecretVault und lokal erkannte KI-Dienste prüfen
pnpm ramulus vault status

# API-Schlüssel sicher über stdin hinterlegen (niemals als Shell-Argument)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# Gespeicherte Zugangsdaten live verifizieren oder ungenutzte Einträge entfernen
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## Isolierte Multi-Account-Profile

Benötigen Sie getrennte private und geschäftliche Konten für dieselbe Agent-CLI? Ramulus unterstützt **isolierte Profile** mit eigenen Umgebungs-Stammverzeichnissen je Profil (etwa `KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME` sowie isolierte Gemini- und Antigravity-Verzeichnisse):

```sh
# Isolierte Profile eines Executors auflisten
pnpm ramulus agents profiles claude

# In ein dediziertes isoliertes Profil anmelden
pnpm ramulus agents login claude --profile work
```

Jedes isolierte Profil speichert seinen eigenen Authentifizierungsstatus in privaten Host-Verzeichnissen (`<RAMULUS_HOME>/...`), sodass Kontowechsel niemals mit dem globalen Terminal-CLI-Zustand kollidieren.
