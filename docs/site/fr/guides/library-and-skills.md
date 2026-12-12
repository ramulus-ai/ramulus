---
title: Library, Skills (ramulus-env), MCP et Hooks
description: Organisez vos instructions réutilisables, Skills multi-fichiers, Profiles, Suites, serveurs MCP et Hooks natifs — préparés proprement par Agent sans modifier vos répertoires personnels.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP et Hooks

[English](../../en/guides/library-and-skills.md)

La destination **Library** centralise l'ensemble des ressources de prompt réutilisables et des intégrations d'outils que vous partagez entre vos Agents — **Instructions**, **Skills**, **Profiles**, **Suites**, **serveurs MCP**, **Hooks** et **Native Sync** optionnel — et les injecte proprement par session dans des répertoires de staging privés du Host (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## `ramulus-env` sans installation vs `ramulus-skills` utilisateur

Chaque Agent lancé dans Ramulus connaît automatiquement son environnement grâce à deux mécanismes de staging strictement séparés :

1. **Guidage d'environnement L0 + routeur système de Skills `ramulus-env` toujours actif** — Injecte un en-tête compact (`<= 350` jetons) contenant les faits en direct du Workspace et du dépôt, et regroupe tous les Skills intégrés de Ramulus (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui`, etc.) derrière un unique Skill d'index `ramulus-env` de premier niveau (surcoût de prompt en `O(1)`, aucune pollution du sélecteur de commandes `/`).
2. **Routeur utilisateur `ramulus-skills` optionnel** — Sépare nettement vos Skills personnels et d'équipe des Skills intégrés afin que les capacités Ramulus ne rognent jamais sur le budget de vos Skills personnalisés (par exemple la limite de 1024 octets de description de Codex).

## Créer des Skills autonomes

Un Skill Ramulus est un dossier portable contenant un fichier d'entrée `SKILL.md` ainsi que des fichiers facultatifs `references/*.md` :

```text
my-review-skill/
├── SKILL.md           # Description de déclenchement, règles de workflow et pointeurs
└── references/
    └── checklist.md   # Chargé progressivement à la demande
```

Chaque adaptateur indique honnêtement son mode de livraison (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback` ou `builtin`). Vous pouvez également gérer vos Skills et les stratégies de lien ou de copie depuis le CLI :

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Serveurs MCP unifiés et MCP Router

Enregistrez une seule fois dans Library vos serveurs MCP stdio, Streamable HTTP ou SSE hérités, et liez les identifiants du SecretVault par ID afin qu'aucun jeton ne reste en clair dans des fichiers de configuration :

```sh
# Ajouter un serveur MCP HTTP ou stdio limité à certains Agents
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Activer le MCP Router (connexion à la demande ou code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## Hooks natifs et Native Sync optionnel

- **Hooks natifs** : associez des hooks de commande (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) traduits vers le moteur de hooks natif de chaque Agent lorsqu'il est pris en charge (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). La gouvernance d'exécution des hooks reste strictement réservée à l'humain sous l'autorité du Host.
- **Native Sync optionnel** : par défaut, Ramulus n'écrit jamais dans `~/.claude`, `~/.codex` ni `~/.agents`. Si vous souhaitez répliquer vos serveurs MCP, Skills ou Instructions de Library vers vos CLI autonomes du terminal, activez explicitement **Native Sync** dans Library — avec aperçu WYSIWYG et retour arrière propre (`--put-back`).
- **Profiles et Suites** : regroupez Instructions, Skills, serveurs MCP et prompts de départ dans des **Profiles** et **Suites** partageables (exportables sous forme de paquets portables via `ramulus library project export`).
