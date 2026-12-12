---
title: Démarrage rapide
description: Lancez Ramulus depuis les sources, connectez votre premier Agent de codage externe, ouvrez un Workspace et exécutez votre premier tour avec approbation native.
section: getting-started
order: 2
---

# Démarrage rapide

[English](../../en/getting-started/quickstart.md)

Consultez les programmes d’installation et les notes de version sur [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases). Choisissez le fichier adapté à votre système et à votre processeur. S’il manque, lancez Ramulus depuis les sources en suivant les étapes ci-dessous.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`

## Prérequis

| Prérequis | Version recommandée | Remarques |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Requis pour le runtime du Host et la chaîne de build |
| **pnpm** | `10.28.1` | Gestionnaire de paquets du monorepo (`corepack enable`) |
| **Git** | `2.40+` | Requis pour les workflows de Worktrees multi-niveaux et de diffs |
| **CLI d'Agent externe** | Au moins 1 | ex. `claude`, `codex`, `opencode`, `gemini`, `pi` ou tout CLI ACP v1 |
| **Chaîne d'outils Rust** *(optionnel)* | Stable | Nécessaire uniquement pour recompiler le pilote natif `ramulus-computer` depuis les sources |

## 1. Installer les dépendances et lancer

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Installer les dépendances du monorepo
pnpm install --frozen-lockfile

# Lancer Desktop et démarrer automatiquement le Host local (avec rechargement à chaud HTTP en processus)
pnpm dev
```

Modes de lancement courants selon votre environnement :

| Commande | Ce qui est démarré |
| --- | --- |
| `pnpm dev` | Electron Desktop connecté au Host local géré. |
| `pnpm dev:all` | Host à rechargement à chaud à deux niveaux accompagné de Desktop (ajoutez `--web` pour lancer aussi Web/H5, ou `--takeover` pour reprendre un Host géré inactif). |
| `pnpm host` | Service Host local au premier plan sans ouvrir Desktop (idéal pour les serveurs Linux sans écran). |
| `pnpm start:web` | Compile le bundle PWA Web/H5 et démarre un Host qui le sert. Lancez `pnpm ramulus host pair` pour obtenir un lien d'appairage navigateur à usage unique. |
| `pnpm ramulus status` | Vérifie que votre Host local est joignable et affiche les Workspaces autorisés. |

## 2. Terminer l'assistant de premier démarrage

Dans l’écran de connexion de [ramulus.app](https://ramulus.app), saisissez l’adresse du Host et le code à huit caractères généré dans **Paramètres › Appairage des appareils** sur l’ordinateur qui exécute Ramulus. Vous pouvez aussi coller une invitation ou reporter l’appairage. Sur téléphone, la configuration de la barre de navigation est ignorée.

Sur votre ordinateur, vérifiez ces réglages au premier démarrage ou plus tard selon vos besoins.

- **Apparence et typographie** — Choisissez le thème clair ou sombre, sélectionnez l'une des six palettes OKLCH (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) et adoptez un préréglage de lecture (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Rail de destinations et mise en page** — Décidez si le rail de destinations de `54px` reste affiché et quelles destinations (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) sont épinglées.
- **Détection des Agents** — Ramulus sonde automatiquement votre `PATH` et les emplacements d'installation standards pour détecter les CLI d'Agents externes pris en charge sans modifier leurs fichiers de configuration.
- **Autorisations (macOS / Linux)** — Passez en revue, si besoin, les autorisations Enregistrement de l'écran, Accessibilité, Réseau local et Microphone si vous comptez utiliser Ramulus Computer, la dictée vocale ou la découverte LAN.

## 3. Connecter votre premier Agent externe

Si vous utilisez déjà Claude Code, Codex, OpenCode, Gemini CLI ou tout autre CLI pris en charge dans votre terminal, **aucune connexion supplémentaire n'est requise** — Ramulus réutilise automatiquement votre authentification native.

Vous pouvez aussi inspecter, installer ou vous connecter via le CLI ou dans **Paramètres › Agents** :

```sh
# Lister tous les exécuteurs détectés, leurs versions et leur état de connexion
pnpm ramulus agents

# Vérifier les dernières versions officielles et installer un exécuteur via son canal natif
pnpm ramulus agents check
pnpm ramulus agents install codex

# Lancer un flux de connexion unifié ou associer un identifiant SecretVault
pnpm ramulus agents login claude
```

## 4. Ouvrir un Project et exécuter votre premier tour

1. Appuyez sur **`⌘O`** (macOS) ou **`Ctrl+O`** (Windows/Linux) pour importer un dossier, scanner un répertoire parent à la recherche de dépôts Git ou cloner directement depuis GitHub.
2. Appuyez sur **`⌘T`** pour ouvrir un nouveau brouillon d'Agent dans ce Workspace. Rien n'est écrit sur le Host tant que vous n'avez pas envoyé votre premier prompt.
3. Choisissez une puce **Exécuteur**, un **Modèle**, un niveau **Thinking Effort / Fast Tier** et un **mode d'autorisation** (`Read-only`, `Always ask`, `Auto` ou `Full access`).
4. Envoyez votre prompt. Toute demande d'autorisation d'outil, question de clarification ou plan natif émis par l'Agent externe s'affiche directement dans le fil de conversation et transmet votre décision via le protocole natif de l'Agent.

## Étapes suivantes

- Découvrez comment Hosts, Projects, Workspaces, Worktrees et Agents s'articulent dans [Concepts clés et modèle de travail](work-model.md).
- Explorez les 18 adaptateurs intégrés et Custom ACP dans [Vue d'ensemble des Agents externes](../agents/overview.md).
- Appairez votre téléphone ou un autre ordinateur dans [Multi-Host et Relay auto-hébergé](../guides/multi-host-and-relay.md).
