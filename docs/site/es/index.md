---
title: Introducción a Ramulus
description: "Usa Ramulus en todos tus dispositivos. Organiza los agentes de programación en un árbol de proyectos y sigue varias tareas a la vez en paneles divididos."
section: getting-started
order: 1
---

# Introducción a Ramulus

[English](../en/index.md)

**Ramulus es un entorno de trabajo local para agentes de programación.** Inicia una tarea en el móvil, revisa los cambios en el navegador y retoma la conversación en el ordenador. En la aplicación de escritorio, iOS, Android y la web puedes ejecutar comandos, trabajar con archivos, asignar tareas y aprobar acciones.

Puedes [iniciar una PWA local con npm](getting-started/quickstart.md#npm), conectar un ordenador desde [ramulus.app](https://ramulus.app) o descargar la aplicación de escritorio. Los proyectos y los Agents se ejecutan en el ordenador que conectes.

## Por qué Ramulus

- **Un árbol de proyectos y varios paneles.** La barra lateral izquierda agrupa los espacios de trabajo y los árboles de trabajo de Git por proyecto. Despliega un agente para ver sus subtareas, sesiones de navegador y terminales. Divide la vista para consultar la conversación, los cambios y los resultados de las pruebas a la vez. En el móvil, los dos paneles se apilan en vertical y se muestran uno junto al otro en horizontal si hay suficiente espacio.
- **Programación según las dependencias.** Un agente coordina la publicación y delega las pruebas y las notas de la versión en espacios de trabajo distintos. El agente de pruebas puede repartirlas a su vez por plataforma. En el grafo de orquestación, conecta las dos pruebas con la revisión final para que esta espere a ambos resultados. Usa árboles de trabajo independientes para aislar los cambios en paralelo.
- **Tus herramientas habituales.** Ramulus se integra con al menos 21 agentes, entre ellos Codex, Claude Code y Gemini CLI, mediante sus propias interfaces de línea de comandos y protocolos. Conservas tus cuentas y procesos de aprobación. Por defecto, las habilidades integradas se cargan desde directorios privados de cada sesión.
- **Tú eliges dónde aplicar las extensiones.** En la biblioteca puedes asignar habilidades, servidores MCP e instrucciones por agente y espacio de trabajo. La sincronización nativa está activada por defecto y escribe las entradas gestionadas en los archivos de configuración de las herramientas. Puedes consultar las asignaciones antes de aplicarlas, resolver conflictos, restaurar copias de seguridad o desactivar la sincronización.
- **Observa y toma el control.** Con Computer Use, los agentes manejan las ventanas autorizadas. Ramulus Browser les permite comprobar páginas web. La interfaz generativa (GenUI) te permite explorar informes de pruebas o comparar opciones en tarjetas interactivas que se ejecutan en un entorno aislado dentro de la conversación.

## Elige tu punto de partida

| Objetivo | Comienza aquí |
| --- | --- |
| Descargar Ramulus o ejecutarlo con npm o desde el código fuente | [Inicio rápido](getting-started/quickstart.md) |
| Comprender Host, Project, Workspace, Worktree y Agent | [Conceptos fundamentales y modelo de trabajo](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode o Custom ACP | [Al menos 21 Agents externos integrados](agents/overview.md) |
| Ejecutar varios Agents en paralelo sobre Git Worktrees apilados | [Workbench, paneles divididos y Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinar DAGs multi-Agent, bifurcaciones y paquetes de contexto | [Orquestación multi-Agent y bifurcación de contexto](guides/orchestration.md) |
| Emparejar tu teléfono o desplegar un Relay E2EE autoalojado | [Multi-Host, emparejamiento móvil y Relay autoalojado](guides/multi-host-and-relay.md) |
| Consultar indicadores de CLI, códigos de salida y Pinned Agent Mode | [Referencia del CLI y contrato de automatización](reference/cli.md) |
| Revisar líneas rojas de autorización y garantías de cifrado | [Arquitectura de seguridad, permisos y privacidad](reference/security-and-privacy.md) |

## Código abierto y alojamiento propio

Todo el código de Ramulus está disponible en [GitHub](https://github.com/ramulus-ai/ramulus). El Host, los clientes y el servicio de retransmisión usan la licencia Apache 2.0. El controlador nativo deriva de [Cua](https://github.com/trycua/cua) y conserva la licencia MIT. Conecta varios equipos por red local, Tailscale o un servidor de retransmisión propio con cifrado de extremo a extremo.
