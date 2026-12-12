---
title: Orquestación multi-Agent y bifurcación de contexto
description: Delega subagentes recursivos y grafos DAG de tareas, inspecciona la topología en vivo en Coordination Graph y bifurca sesiones de forma nativa o con transferencia de contexto.
section: guides
order: 2
---

# Orquestación multi-Agent y bifurcación de contexto

[English](../../en/guides/orchestration.md)

Ramulus hace posible la colaboración multi-Agent estructurada sin copias frágiles de prompts ni bucles de sondeo. Cualquier Agent autorizado puede dividir el trabajo en Agents hijos delegados, coordinar dependencias como un DAG, esperar limpiamente sobre SSE y pasar paquetes de referencia compactos entre niveles.

## Delegación recursiva y DAGs de tareas

Un Agent coordinador puede crear Agents hijos especializados —dentro del mismo Workspace, en nuevos Git Worktrees hermanos o en un Host par remoto autorizado— mientras el Host garantiza la seguridad monótona de linaje:

- **Delegación y permisos** La profundidad de cada Agent hijo es `depth = parent.depth + 1`. Un Agent hijo no puede elevar su `permissionMode` por encima del de su padre ni ampliar la lista `allowedPeerHostIds` de este.
- **Transferencia `ContextBundle` basada en referencias**: En lugar de inflar las ventanas de contexto con transcripciones completas, los padres pasan referencias estructuradas (rutas de archivo, rangos de líneas, diffs, IDs de Spec e informes de hijos anteriores).
- **Esperas SSE sin sondeo**: Los Agents se bloquean limpiamente mediante `ramulus agent wait` en lugar de desperdiciar turnos consultando en bucle:

```sh
# Esperar hasta que todos los workers delegados se estabilicen o requieran atención (el tiempo límite nunca cancela trabajo)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# Recopilar informes finales estructurados de los workers completados
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Abre la pestaña **Coordination Graph** en el Workbench para inspeccionar en tiempo real la topología de orquestación:

- Visualiza árboles padre/hijo (`ramulus graph tree`), aristas de dependencia DAG (`ramulus graph dag`), linaje de ancestros (`ramulus graph lineage`) e impacto descendente (`ramulus graph impact`).
- Detecta de un vistazo nodos bloqueados, aprobaciones nativas pendientes o workers con fallos y haz clic directamente en cualquier nodo para abrir su conversación en vivo.

## Bifurcación de conversaciones y copia de contexto

¿Necesitas dividir una investigación en dos direcciones o cambiar de ejecutor a mitad de una tarea sin perder el avance?

- **Bifurcación nativa de protocolo**: Siempre que un Agent externo anuncia soporte nativo de bifurcación de sesiones (como OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi o Hermes Agent), Ramulus ejecuta una bifurcación nativa instantánea que conserva la estructura propia de la sesión del Agent.
- **Bifurcación con transferencia de contexto**: Para ejecutores sin bifurcación nativa —o al bifurcar **entre distintos ejecutores** (por ejemplo, traspasar una investigación de Claude Code a Codex)— Ramulus genera una cápsula estructurada de transferencia de contexto para que el nuevo Agent hermano continúe de inmediato con total continuidad.
- **Copiar contexto**: Haz clic derecho en cualquier turno o conversación para copiar un paquete de contexto limpio y censurado listo para pegar en otro Agent, un Spec o un gestor de incidencias.
