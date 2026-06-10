# Шаблон Cursor Rules для нового проекта

Для каждого нового проекта создай файл `.cursor/rules/plane-agent.mdc`
и измени значения workspace, project, server под свой проект.

## Пример для другого проекта

```markdown
---
description: Plane task management — auto-fetch agent tasks
globs:
alwaysApply: true
---

# Plane Task Agent

## Project Context

This codebase is **my-other-project**.

**Plane mapping:**
- Workspace: `masterclinic`
- Projects: `ROSATOM`, `ROSATOM2`
- Server: `other-server` (SSH alias: my-server)
- Deploy path: `/opt/my-project`

## Workflow

1. `get_agent_tasks` (workspace: `masterclinic`, project: `ROSATOM`)
2. `take_issue` → In Progress
3. Do the work
4. `deploy` (server: `other-server`, project: `my-other-project`)
5. `complete_issue` with comment
```

## Как добавить новый сервер

1. Добавь SSH-алиас в `~/.ssh/config`
2. Добавь сервер в `PLANE_SERVERS` в `~/.cursor/mcp.json`
3. Добавь маппинг проекта в `PLANE_PROJECT_MAP`
4. Создай `.cursor/rules/plane-agent.mdc` в проекте
