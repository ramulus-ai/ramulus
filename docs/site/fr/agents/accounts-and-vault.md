---
title: Comptes IA, profils isolés et SecretVault
description: Gérez les connexions CLI natives, les clés API protégées dans le SecretVault adossé au trousseau du système et les profils multi-comptes isolés sans modifier votre répertoire personnel.
section: agents
order: 3
---

# Comptes IA, profils isolés et SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulus sépare **la manière dont les Agents s'authentifient** de **la manière dont vos Workspaces sont organisés**, vous permettant de combiner proprement vos connexions terminal existantes, des clés API chiffrées par le système d'exploitation et des comptes professionnels/personnels isolés.

## Authentification native sans mutation

Par défaut, chaque Agent externe s'exécute avec votre session et vos identifiants natifs existants — que vous soyez connecté via OAuth Claude Code, connexion ChatGPT/Codex, GitHub Copilot CLI ou Gemini CLI. Ramulus vérifie la disponibilité et les quotas sans jamais copier de secrets en clair ni réécrire `~/.claude`, `~/.codex` ou `~/.agents`.

```sh
# Inspecter l'état de connexion et la santé des quotas / limites de débit des exécuteurs
pnpm ramulus agents accounts

# Lancer un flux de connexion interactif ou OAuth autorisé
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## SecretVault du Host

Lorsque vous préférez l'authentification par clé API, des passerelles personnalisées compatibles OpenAI/Anthropic ou des jetons de serveurs MCP, enregistrez-les dans le **`SecretVault`** chiffré du Host plutôt que dans des fichiers `.env` en clair :

- **Protection par le trousseau du système** : les clés maîtresses du coffre sont stockées dans le trousseau natif de la plateforme (`dev.ramulus.host.vault` dans macOS Keychain, Windows Credential Manager ou Linux Secret Service).
- **Aucun affichage en clair** : les secrets sont transmis via `--secret-stdin` ou des champs masqués dans l'interface, vérifiés en direct auprès du fournisseur et enregistrés automatiquement dans le filtre de masquage du Host afin qu'aucune valeur ne fuite dans les journaux, les sorties terminal, la recherche d'historique ou les notifications push.
- **Protection par références** : la suppression d'un identifiant référencé par un profil actif ou un serveur MCP renvoie une erreur de conflit `409`, sauf si vous passez explicitement `--force`.

```sh
# Vérifier le niveau de protection de SecretVault et les services IA détectés localement
pnpm ramulus vault status

# Enregistrer une clé API de façon sûre via stdin (jamais en argument shell)
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# Vérifier en direct les identifiants enregistrés ou supprimer les entrées inutilisées
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## Profils multi-comptes isolés

Besoin de comptes personnel et entreprise distincts pour un même CLI d'Agent ? Ramulus prend en charge des **profils isolés** adossés à des racines d'environnement propres à chaque profil (telles que `KIRO_HOME`, `KIMI_CODE_HOME`, `CODEBUDDY_CONFIG_DIR`, `HERMES_HOME` ainsi que des répertoires isolés pour Gemini et Antigravity) :

```sh
# Lister les profils isolés d'un exécuteur
pnpm ramulus agents profiles claude

# Se connecter à un profil isolé dédié
pnpm ramulus agents login claude --profile work
```

Chaque profil isolé stocke son propre état d'authentification dans des répertoires privés du Host (`<RAMULUS_HOME>/...`), si bien que changer de compte n'entre jamais en collision avec l'état global de vos CLI dans le terminal.
