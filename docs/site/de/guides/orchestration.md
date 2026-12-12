---
title: Multi-Agent-Orchestrierung & Kontext-Fork
description: Delegieren Sie rekursive Subagents und DAG-Aufgabengraphen, prüfen Sie die Live-Topologie im Coordination Graph und forken Sie Sitzungen nativ oder mit Kontextübernahme.
section: guides
order: 2
---

# Multi-Agent-Orchestrierung & Kontext-Fork

[English](../../en/guides/orchestration.md)

Ramulus ermöglicht strukturierte Zusammenarbeit mehrerer Agents ohne fehleranfälliges Kopieren von Prompts oder Polling-Schleifen. Jeder autorisierte Agent kann Arbeit an delegierte Child-Agents aufteilen, Abhängigkeiten als DAG koordinieren, sauber über SSE warten und kompakte Referenzpakete über Ebenen hinweg weitergeben.

## Rekursive Delegation & Aufgaben-DAGs

Ein koordinierender Agent kann spezialisierte Child-Agents starten – im selben Workspace, in neuen parallelen Git-Worktrees oder auf einem autorisierten entfernten Peer-Host –, während der Host eine monotone Abstammungssicherheit durchsetzt:

- **Delegation und Berechtigungen** Für jeden untergeordneten Agent gilt `depth = parent.depth + 1`. Untergeordnete Agents dürfen weder den `permissionMode` noch die Liste `allowedPeerHostIds` des übergeordneten Agents erweitern.
- **Referenzbasierte `ContextBundle`-Übergabe**: Statt Kontextfenster mit Rohtranskripten aufzublähen, reichen Eltern-Agents strukturierte Referenzen weiter (Dateipfade, Zeilenbereiche, Diffs, Spec-IDs und vorherige Abschlussberichte von Child-Agents).
- **SSE-Warten ohne Polling**: Agents warten ereignisgesteuert über `ramulus agent wait`, statt Durchläufe in Abfrageschleifen zu verschwenden:

```sh
# Warten, bis alle delegierten Worker abgeschlossen sind oder Aufmerksamkeit erfordern (ein Timeout bricht laufende Arbeit niemals ab)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# Strukturierte Abschlussberichte abgeschlossener Worker einsammeln
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Öffnen Sie den Tab **Coordination Graph** in der Workbench, um die aktive Orchestrierungstopologie in Echtzeit zu inspizieren:

- Betrachten Sie Eltern-/Kind-Bäume (`ramulus graph tree`), DAG-Abhängigkeitskanten (`ramulus graph dag`), Abstammungslinien (`ramulus graph lineage`) und nachgelagerte Auswirkungen (`ramulus graph impact`).
- Erkennen Sie blockierte Knoten, ausstehende native Berechtigungsfreigaben oder fehlgeschlagene Worker auf einen Blick und wechseln Sie per Klick direkt in die Live-Konversation jedes Knotens.

## Konversations-Fork & Kontext kopieren

Möchten Sie eine Analyse in zwei Richtungen verfolgen oder mitten in einer Aufgabe den Executor wechseln, ohne Fortschritt zu verlieren?

- **Nativer Protokoll-Fork**: Sobald ein externer Agent natives Sitzungs-Forking unterstützt (wie OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi oder Hermes Agent), führt Ramulus einen sofortigen nativen Fork aus, der die eigene Sitzungsstruktur des Agents bewahrt.
- **Fork mit Kontextübernahme**: Für Executoren ohne nativen Fork – oder beim Forken **zwischen verschiedenen Executoren** (etwa um eine mit Claude Code begonnene Untersuchung an Codex zu übergeben) – erzeugt Ramulus eine strukturierte Kontextkapsel, damit der neue Schwester-Agent nahtlos weiterarbeiten kann.
- **Kontext kopieren**: Klicken Sie mit der rechten Maustaste auf einen beliebigen Durchlauf oder eine Konversation, um ein sauberes, von Geheimnissen bereinigtes Kontextpaket zum Einfügen in einen anderen Agent, eine Spec oder einen Issue-Tracker zu kopieren.
