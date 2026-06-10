#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ─── Configuration ───────────────────────────────────────────────────────────

const PLANE_URL = process.env.PLANE_URL || "https://tasks.rakhmanov.studio";

// ─── Servers configuration ───────────────────────────────────────────────────
// PLANE_SERVERS env: JSON array of servers, each with SSH alias and project mappings
// PLANE_PROJECT_MAP env: JSON object mapping Plane project identifiers → server + project
// e.g. {"POTOK":{"server":"production","project":"rakhmanov.studio"},"MASTE":{"server":"production","project":"masterclinic"}}

interface ServerProject {
  path: string;
  deploy: string;
  branch?: string;
}

interface ServerConfig {
  name: string;
  sshAlias: string;
  projects: Record<string, ServerProject>;
}

interface ProjectMapping {
  server: string;
  project: string;
}

function getServers(): ServerConfig[] {
  const raw = process.env.PLANE_SERVERS;
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function getServer(name?: string): ServerConfig | undefined {
  const servers = getServers();
  if (!name) return servers[0];
  return servers.find(
    (s) => s.name.toLowerCase() === name.toLowerCase()
  );
}

function getProjectMap(): Record<string, ProjectMapping> {
  const raw = process.env.PLANE_PROJECT_MAP;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function getServerForPlaneProject(planeProjectIdentifier: string): { server: ServerConfig; project: ServerProject; projectName: string } | null {
  const map = getProjectMap();
  const mapping = map[planeProjectIdentifier] || map[planeProjectIdentifier.toUpperCase()];
  if (!mapping) return null;
  const srv = getServer(mapping.server);
  if (!srv) return null;
  const proj = srv.projects[mapping.project];
  if (!proj) return null;
  return { server: srv, project: proj, projectName: mapping.project };
}

async function sshExec(
  sshAlias: string,
  command: string,
  timeoutMs = 120_000
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(
    "ssh",
    ["-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=no", sshAlias, command],
    { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }
  );
  return { stdout, stderr };
}

interface WorkspaceConfig {
  slug: string;
  apiKey: string;
}

function getWorkspaces(): WorkspaceConfig[] {
  const raw = process.env.PLANE_WORKSPACES;
  if (!raw) return [];
  // Format: "slug1:apikey1,slug2:apikey2"
  return raw.split(",").map((entry) => {
    const [slug, apiKey] = entry.trim().split(":");
    return { slug, apiKey };
  });
}

function getWorkspace(slug: string): WorkspaceConfig | undefined {
  return getWorkspaces().find(
    (w) => w.slug.toLowerCase() === slug.toLowerCase()
  );
}

function getDefaultWorkspace(): WorkspaceConfig | undefined {
  return getWorkspaces()[0];
}

// ─── Plane API helpers ───────────────────────────────────────────────────────

async function planeAPI(
  method: string,
  path: string,
  apiKey: string,
  body?: unknown
): Promise<unknown> {
  const url = `${PLANE_URL}${path}`;
  const headers: Record<string, string> = {
    "X-API-Key": apiKey,
    "Content-Type": "application/json",
  };
  const resp = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Plane API ${method} ${path} → ${resp.status}: ${text}`);
  }
  return resp.json();
}

async function planeGet(path: string, apiKey: string) {
  return planeAPI("GET", path, apiKey);
}

async function planePost(path: string, apiKey: string, body: unknown) {
  return planeAPI("POST", path, apiKey, body);
}

async function planePatch(path: string, apiKey: string, body: unknown) {
  return planeAPI("PATCH", path, apiKey, body);
}

// ─── Issue formatting ────────────────────────────────────────────────────────

function stripHtml(html?: string): string {
  return html?.replace(/<[^>]+>/g, "").trim() || "";
}

function htmlLinks(html?: string): Array<{ label: string; url: string; kind: string }> {
  if (!html) return [];
  const links: Array<{ label: string; url: string; kind: string }> = [];
  const imgRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  const anchorRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = imgRegex.exec(html))) {
    links.push({ label: "image", url: match[1], kind: "image" });
  }
  while ((match = anchorRegex.exec(html))) {
    links.push({
      label: stripHtml(match[2]) || "link",
      url: match[1],
      kind: /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(match[1]) ? "image" : "file",
    });
  }

  return links;
}

function formatLinks(title: string, links: Array<{ label: string; url: string; kind: string }>): string {
  if (links.length === 0) return "";
  const unique = new Map<string, { label: string; url: string; kind: string }>();
  for (const link of links) unique.set(`${link.kind}:${link.url}`, link);
  return `\n\n### ${title}\n` + Array.from(unique.values())
    .map((link) => `- **${link.kind}** ${link.label}: ${link.url}`)
    .join("\n");
}

function attachmentFromAny(item: any): { label: string; url: string; kind: string } | null {
  const url =
    item?.asset ||
    item?.file ||
    item?.url ||
    item?.src ||
    item?.attachment ||
    item?.attributes?.asset ||
    item?.attributes?.file;
  if (!url || typeof url !== "string") return null;
  const label = item?.name || item?.filename || item?.file_name || item?.title || "attachment";
  const kind = /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(url) ? "image" : "file";
  return { label, url, kind };
}

function formatIssue(issue: any, projectIdentifier?: string): string {
  const id = projectIdentifier
    ? `${projectIdentifier}-${issue.sequence_id}`
    : issue.id;
  const priority =
    issue.priority && issue.priority !== "none"
      ? `[${issue.priority.toUpperCase()}]`
      : "";
  const assignees =
    issue.assignee_details?.map((a: any) => a.display_name).join(", ") || "";
  const state = issue.state_detail?.name || "";
  const stateGroup = issue.state_detail?.group || "";
  const dueDate = issue.target_date || "";
  const labels =
    issue.label_details?.map((l: any) => l.name).join(", ") || "";

  let lines = [`## ${id} ${priority} ${issue.name}`.trim()];
  if (state) lines.push(`**Status:** ${state} (${stateGroup})`);
  if (assignees) lines.push(`**Assignees:** ${assignees}`);
  if (dueDate) lines.push(`**Due:** ${dueDate}`);
  if (labels) lines.push(`**Labels:** ${labels}`);
  if (issue.start_date) lines.push(`**Start:** ${issue.start_date}`);

  const desc = stripHtml(issue.description_html);
  if (desc && desc !== "") {
    lines.push("", "### Description", desc);
  }

  lines.push(
    "",
    `🔗 ${PLANE_URL}/${issue.workspace_detail?.slug || "?"}/projects/${issue.project}/issues/${issue.id}`
  );
  return lines.join("\n");
}

function formatIssueCompact(issue: any, projectIdentifier?: string): string {
  const id = projectIdentifier
    ? `${projectIdentifier}-${issue.sequence_id}`
    : `#${issue.sequence_id}`;
  const priority =
    issue.priority && issue.priority !== "none"
      ? `[${issue.priority.toUpperCase()}] `
      : "";
  const state = issue.state_detail?.name || "";
  const due = issue.target_date ? ` | due: ${issue.target_date}` : "";
  return `- ${id} ${priority}${issue.name} — ${state}${due}`;
}

// ─── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "plane",
  version: "1.0.0",
});

// ═══ Tool: list_workspaces ═══════════════════════════════════════════════════

server.tool(
  "list_workspaces",
  "List all configured Plane workspaces",
  {},
  async () => {
    const workspaces = getWorkspaces();
    if (workspaces.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No workspaces configured. Set PLANE_WORKSPACES env var as 'slug1:apikey1,slug2:apikey2'",
          },
        ],
      };
    }

    const lines = workspaces.map((w, i) => `${i + 1}. **${w.slug}**`);
    return {
      content: [
        {
          type: "text" as const,
          text: `## Configured Workspaces\n\n${lines.join("\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: list_projects ═════════════════════════════════════════════════════

server.tool(
  "list_projects",
  "List all projects in a Plane workspace",
  {
    workspace: z
      .string()
      .optional()
      .describe("Workspace slug (default: first configured)"),
  },
  async ({ workspace }) => {
    const ws = workspace
      ? getWorkspace(workspace)
      : getDefaultWorkspace();
    if (!ws) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Workspace "${workspace || "default"}" not found. Use list_workspaces to see available.`,
          },
        ],
      };
    }

    const data: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/`,
      ws.apiKey
    );
    const projects = data.results || [];

    if (projects.length === 0) {
      return {
        content: [
          { type: "text" as const, text: `No projects in workspace **${ws.slug}**` },
        ],
      };
    }

    const lines = projects.map(
      (p: any) => `- **${p.identifier}** — ${p.name} (${p.total_members} members)`
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `## Projects in ${ws.slug}\n\n${lines.join("\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: list_issues ═══════════════════════════════════════════════════════

server.tool(
  "list_issues",
  "List issues/tasks in a Plane project. Filter by status group, priority, or assignee.",
  {
    workspace: z.string().optional().describe("Workspace slug (default: first configured)"),
    project: z.string().describe("Project identifier (e.g. POTOK, MASTE) or project UUID"),
    status: z
      .enum(["backlog", "unstarted", "started", "completed", "cancelled"])
      .optional()
      .describe("Filter by state group"),
    priority: z
      .enum(["urgent", "high", "medium", "low", "none"])
      .optional()
      .describe("Filter by priority"),
    limit: z.number().optional().describe("Max results (default 50)"),
  },
  async ({ workspace, project, status, priority, limit }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return {
        content: [{ type: "text" as const, text: "Workspace not found." }],
      };

    // Resolve project identifier to UUID
    const projectId = await resolveProjectId(ws, project);
    if (!projectId)
      return {
        content: [
          { type: "text" as const, text: `Project "${project}" not found in workspace ${ws.slug}.` },
        ],
      };

    const params = new URLSearchParams();
    if (status) params.set("state__group", status);
    if (priority) params.set("priority", priority);
    params.set("per_page", String(limit || 50));
    params.set("expand", "state_detail,assignee_details,label_details");

    const qs = params.toString() ? `?${params.toString()}` : "";
    const data: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${qs}`,
      ws.apiKey
    );

    const issues = data.results || [];
    if (issues.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `No issues found in **${projectId.identifier}** with given filters.`,
          },
        ],
      };
    }

    const lines = issues.map((i: any) =>
      formatIssueCompact(i, projectId.identifier)
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `## Issues in ${projectId.identifier} (${ws.slug})\n**Total: ${data.total_results || issues.length}**\n\n${lines.join("\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: get_issue ═════════════════════════════════════════════════════════

server.tool(
  "get_issue",
  "Get full details of a specific issue by its identifier (e.g. POTOK-4) or UUID",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    issue: z.string().describe("Issue identifier like POTOK-4 or issue UUID"),
    project: z.string().optional().describe("Project identifier (needed if using issue UUID)"),
  },
  async ({ workspace, issue, project }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return {
        content: [{ type: "text" as const, text: "Workspace not found." }],
      };

    let projectId: { id: string; identifier: string } | null = null;
    let issueId: string;

    // Parse "POTOK-4" format
    const match = issue.match(/^([A-Z0-9]+)-(\d+)$/);
    if (match) {
      const [, projIdent, seqId] = match;
      projectId = await resolveProjectId(ws, projIdent);
      if (!projectId)
        return {
          content: [
            {
              type: "text" as const,
              text: `Project "${projIdent}" not found.`,
            },
          ],
        };

      // Find issue by sequence_id
      const data: any = await planeGet(
        `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/?expand=state_detail,assignee_details,label_details&search=${seqId}`,
        ws.apiKey
      );
      const found = (data.results || []).find(
        (i: any) => String(i.sequence_id) === seqId
      );
      if (!found)
        return {
          content: [
            { type: "text" as const, text: `Issue ${issue} not found.` },
          ],
        };
      issueId = found.id;
    } else {
      issueId = issue;
      if (project) {
        projectId = await resolveProjectId(ws, project);
      }
    }

    if (!projectId) {
      return {
        content: [
          {
            type: "text" as const,
            text: "Need a project identifier to fetch issue details.",
          },
        ],
      };
    }

    const issueData: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${issueId}/?expand=state_detail,assignee_details,label_details,workspace_detail`,
      ws.apiKey
    );

    const issueLinks = htmlLinks(issueData.description_html);

    // Also fetch comments
    let commentsText = "";
    let commentLinks: Array<{ label: string; url: string; kind: string }> = [];
    try {
      const commentsData: any = await planeGet(
        `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${issueId}/comments/`,
        ws.apiKey
      );
      const comments = commentsData.results || [];
      if (comments.length > 0) {
        commentsText =
          "\n\n### Comments\n" +
          comments
            .map((c: any) => {
              const body = stripHtml(c.comment_html);
              const author = c.actor_detail?.display_name || "Unknown";
              const date = c.created_at?.slice(0, 10) || "";
              commentLinks = commentLinks.concat(
                htmlLinks(c.comment_html).map((link) => ({
                  ...link,
                  label: `${author}: ${link.label}`,
                }))
              );
              return `> **${author}** (${date}): ${body}`;
            })
            .join("\n\n");
      }
    } catch {
      // comments endpoint may differ
    }

    let attachmentLinks: Array<{ label: string; url: string; kind: string }> = [];
    const attachmentEndpoints = [
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${issueId}/attachments/`,
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${issueId}/issue-attachments/`,
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/${issueId}/assets/`,
    ];
    for (const endpoint of attachmentEndpoints) {
      try {
        const data: any = await planeGet(endpoint, ws.apiKey);
        const items = data.results || data;
        if (Array.isArray(items)) {
          attachmentLinks = attachmentLinks.concat(
            items.map(attachmentFromAny).filter(Boolean) as Array<{ label: string; url: string; kind: string }>
          );
        }
      } catch {
        // Plane versions differ; best-effort attachments discovery.
      }
    }

    const assets = [
      ...(Array.isArray(issueData.attachments) ? issueData.attachments : []),
      ...(Array.isArray(issueData.issue_attachments) ? issueData.issue_attachments : []),
      ...(Array.isArray(issueData.assets) ? issueData.assets : []),
    ];
    attachmentLinks = attachmentLinks.concat(
      assets.map(attachmentFromAny).filter(Boolean) as Array<{ label: string; url: string; kind: string }>
    );

    return {
      content: [
        {
          type: "text" as const,
          text:
            formatIssue(issueData, projectId.identifier) +
            formatLinks("Description files and images", issueLinks) +
            commentsText +
            formatLinks("Comment files and images", commentLinks) +
            formatLinks("Plane attachments", attachmentLinks),
        },
      ],
    };
  }
);

// ═══ Tool: update_issue ══════════════════════════════════════════════════════

server.tool(
  "update_issue",
  "Update an issue — change status, priority, assignees, due date, etc.",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    issue: z.string().describe("Issue identifier like POTOK-4 or issue UUID"),
    project: z.string().optional().describe("Project identifier (needed if using UUID)"),
    status: z
      .string()
      .optional()
      .describe("New status — state group (backlog/unstarted/started/completed/cancelled) or exact state name (e.g. 'Agent', 'In Progress', 'Done')"),
    priority: z
      .enum(["urgent", "high", "medium", "low", "none"])
      .optional()
      .describe("New priority"),
    name: z.string().optional().describe("New title"),
    target_date: z.string().optional().describe("Due date in YYYY-MM-DD format"),
    start_date: z.string().optional().describe("Start date in YYYY-MM-DD format"),
  },
  async ({ workspace, issue, project, status, priority, name, target_date, start_date }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const resolved = await resolveIssue(ws, issue, project);
    if (!resolved)
      return { content: [{ type: "text" as const, text: `Issue "${issue}" not found.` }] };

    const body: Record<string, unknown> = {};
    if (priority) body.priority = priority;
    if (name) body.name = name;
    if (target_date) body.target_date = target_date;
    if (start_date) body.start_date = start_date;

    if (status) {
      const states: any = await planeGet(
        `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/states/`,
        ws.apiKey
      );
      const statesList = states.results || states;
      const arr = Array.isArray(statesList) ? statesList : [];
      // Try exact name match first, then group match
      const target =
        arr.find((s: any) => s.name.toLowerCase() === status.toLowerCase()) ||
        arr.find((s: any) => s.group === status);
      if (target) body.state = target.id;
    }

    if (Object.keys(body).length === 0) {
      return {
        content: [
          { type: "text" as const, text: "Nothing to update. Provide at least one field." },
        ],
      };
    }

    await planePatch(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/`,
      ws.apiKey,
      body
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ Issue **${issue}** updated successfully.\n\nChanges: ${JSON.stringify(body, null, 2)}`,
        },
      ],
    };
  }
);

// ═══ Tool: add_comment ═══════════════════════════════════════════════════════

server.tool(
  "add_comment",
  "Add a comment to a Plane issue",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    issue: z.string().describe("Issue identifier like POTOK-4 or UUID"),
    project: z.string().optional().describe("Project identifier"),
    comment: z.string().describe("Comment text"),
  },
  async ({ workspace, issue, project, comment }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const resolved = await resolveIssue(ws, issue, project);
    if (!resolved)
      return { content: [{ type: "text" as const, text: `Issue "${issue}" not found.` }] };

    await planePost(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/comments/`,
      ws.apiKey,
      { comment_html: `<p>${comment}</p>` }
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ Comment added to **${issue}**.`,
        },
      ],
    };
  }
);

// ═══ Tool: create_issue ══════════════════════════════════════════════════════

server.tool(
  "create_issue",
  "Create a new issue/task in a Plane project",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    project: z.string().describe("Project identifier (e.g. POTOK, MASTE)"),
    name: z.string().describe("Issue title"),
    description: z.string().optional().describe("Issue description (plain text)"),
    priority: z
      .enum(["urgent", "high", "medium", "low", "none"])
      .optional()
      .describe("Priority level"),
    status: z
      .enum(["backlog", "unstarted", "started", "completed", "cancelled"])
      .optional()
      .describe("Initial state group (default: backlog)"),
    target_date: z.string().optional().describe("Due date YYYY-MM-DD"),
    start_date: z.string().optional().describe("Start date YYYY-MM-DD"),
  },
  async ({
    workspace,
    project,
    name,
    description,
    priority,
    status,
    target_date,
    start_date,
  }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const projectId = await resolveProjectId(ws, project);
    if (!projectId)
      return {
        content: [
          { type: "text" as const, text: `Project "${project}" not found.` },
        ],
      };

    const body: Record<string, unknown> = { name };
    if (description)
      body.description_html = `<p>${description}</p>`;
    if (priority) body.priority = priority;
    if (target_date) body.target_date = target_date;
    if (start_date) body.start_date = start_date;

    if (status) {
      const states: any = await planeGet(
        `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/states/`,
        ws.apiKey
      );
      const statesList = states.results || states;
      const target = (Array.isArray(statesList) ? statesList : []).find(
        (s: any) => s.group === status
      );
      if (target) body.state = target.id;
    }

    const created: any = await planePost(
      `/api/v1/workspaces/${ws.slug}/projects/${projectId.id}/issues/`,
      ws.apiKey,
      body
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ Created **${projectId.identifier}-${created.sequence_id}**: ${created.name}\n\n🔗 ${PLANE_URL}/${ws.slug}/projects/${projectId.id}/issues/${created.id}`,
        },
      ],
    };
  }
);

// ═══ Tool: get_my_tasks ══════════════════════════════════════════════════════

server.tool(
  "get_my_tasks",
  "Get active tasks (unstarted + in progress) across all projects in a workspace — great for finding what to work on next",
  {
    workspace: z.string().optional().describe("Workspace slug"),
  },
  async ({ workspace }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const projData: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/`,
      ws.apiKey
    );
    const projects = projData.results || [];
    const allIssues: string[] = [];

    for (const proj of projects) {
      for (const group of ["unstarted", "started"]) {
        try {
          const data: any = await planeGet(
            `/api/v1/workspaces/${ws.slug}/projects/${proj.id}/issues/?state__group=${group}&expand=state_detail,assignee_details&per_page=30`,
            ws.apiKey
          );
          const issues = data.results || [];
          for (const i of issues) {
            allIssues.push(formatIssueCompact(i, proj.identifier));
          }
        } catch {
          // skip
        }
      }
    }

    if (allIssues.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `No active tasks found in workspace **${ws.slug}**.`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `## Active Tasks in ${ws.slug}\n\n${allIssues.join("\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: get_agent_tasks ═══════════════════════════════════════════════════

server.tool(
  "get_agent_tasks",
  "Get tasks with 'Agent' status across ALL workspaces and projects. These are tasks explicitly assigned to the AI agent for execution. Use this as the primary tool to find work to do.",
  {
    workspace: z.string().optional().describe("Filter by workspace slug (default: scan ALL workspaces)"),
    project: z.string().optional().describe("Filter by project identifier"),
  },
  async ({ workspace, project }) => {
    const workspaces = workspace
      ? [getWorkspace(workspace)].filter(Boolean) as WorkspaceConfig[]
      : getWorkspaces();

    if (workspaces.length === 0)
      return { content: [{ type: "text" as const, text: "No workspaces configured." }] };

    const agentIssues: string[] = [];

    for (const ws of workspaces) {
      const projData: any = await planeGet(
        `/api/v1/workspaces/${ws.slug}/projects/`,
        ws.apiKey
      );
      let projects = projData.results || [];

      if (project) {
        projects = projects.filter(
          (p: any) => p.identifier.toLowerCase() === project.toLowerCase()
        );
      }

      for (const proj of projects) {
        try {
          const statesData: any = await planeGet(
            `/api/v1/workspaces/${ws.slug}/projects/${proj.id}/states/`,
            ws.apiKey
          );
          const states = statesData.results || statesData;
          const agentState = (Array.isArray(states) ? states : []).find(
            (s: any) => s.name === "Agent"
          );
          if (!agentState) continue;

          // Plane API doesn't support state filter, so we fetch started group and filter client-side
          const data: any = await planeGet(
            `/api/v1/workspaces/${ws.slug}/projects/${proj.id}/issues/?state__group=started&expand=state_detail,assignee_details,label_details&per_page=100`,
            ws.apiKey
          );
          const issues = (data.results || []).filter(
            (i: any) => i.state === agentState.id
          );
          for (const i of issues) {
            const line = formatIssueCompact(i, proj.identifier);
            agentIssues.push(`[${ws.slug}] ${line}`);
          }
        } catch {
          // skip
        }
      }
    }

    if (agentIssues.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No tasks with **Agent** status found. To assign a task to the agent, set its status to \"Agent\" in Plane.",
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `## 🤖 Agent Tasks\n**${agentIssues.length} task(s) ready for execution:**\n\n${agentIssues.join("\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: take_issue ════════════════════════════════════════════════════════

server.tool(
  "take_issue",
  "Take an issue: set its status to 'In Progress' (marks it as being worked on by the agent). Call this before starting work on a task.",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    issue: z.string().describe("Issue identifier like POTOK-4"),
  },
  async ({ workspace, issue }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const resolved = await resolveIssue(ws, issue);
    if (!resolved)
      return { content: [{ type: "text" as const, text: `Issue "${issue}" not found.` }] };

    const states: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/states/`,
      ws.apiKey
    );
    const statesList = states.results || states;
    const agentState = (Array.isArray(statesList) ? statesList : []).find(
      (s: any) => s.name === "Agent"
    );
    const inProgress = (Array.isArray(statesList) ? statesList : []).find(
      (s: any) => s.name === "In Progress"
    );

    if (!agentState)
      return { content: [{ type: "text" as const, text: "Could not find 'Agent' state." }] };

    if (!inProgress)
      return { content: [{ type: "text" as const, text: "Could not find 'In Progress' state." }] };

    const currentIssue: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/?expand=state_detail`,
      ws.apiKey
    );
    const currentStateName = currentIssue.state_detail?.name || "";
    const currentStateId =
      typeof currentIssue.state === "string"
        ? currentIssue.state
        : currentIssue.state?.id;
    const isAgentState =
      currentStateId === agentState.id || currentStateName.toLowerCase() === "agent";
    if (!isAgentState) {
      const currentStateLabel =
        currentStateName ||
        (currentStateId
          ? `state id ${currentStateId}`
          : "unknown");
      return {
        content: [
          {
            type: "text" as const,
            text: `⛔ Refusing to take **${issue}** because its current Plane status is "${currentStateLabel}", not "Agent". Move the task to Agent first.`,
          },
        ],
      };
    }

    await planePatch(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/`,
      ws.apiKey,
      { state: inProgress.id }
    );

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ **${issue}** → In Progress. Starting work.`,
        },
      ],
    };
  }
);

// ═══ Tool: complete_issue ════════════════════════════════════════════════════

server.tool(
  "complete_issue",
  "Mark an issue as Done. Call this after successfully completing a task.",
  {
    workspace: z.string().optional().describe("Workspace slug"),
    issue: z.string().describe("Issue identifier like POTOK-4"),
    comment: z.string().optional().describe("Completion comment (what was done)"),
  },
  async ({ workspace, issue, comment }) => {
    const ws = workspace ? getWorkspace(workspace) : getDefaultWorkspace();
    if (!ws)
      return { content: [{ type: "text" as const, text: "Workspace not found." }] };

    const resolved = await resolveIssue(ws, issue);
    if (!resolved)
      return { content: [{ type: "text" as const, text: `Issue "${issue}" not found.` }] };

    const states: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/states/`,
      ws.apiKey
    );
    const statesList = states.results || states;
    const doneState = (Array.isArray(statesList) ? statesList : []).find(
      (s: any) => s.name === "Done"
    );

    if (!doneState)
      return { content: [{ type: "text" as const, text: "Could not find 'Done' state." }] };

    await planePatch(
      `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/`,
      ws.apiKey,
      { state: doneState.id }
    );

    if (comment) {
      try {
        await planePost(
          `/api/v1/workspaces/${ws.slug}/projects/${resolved.projectId}/issues/${resolved.issueId}/comments/`,
          ws.apiKey,
          { comment_html: `<p>🤖 Agent: ${comment}</p>` }
        );
      } catch {
        // non-critical
      }
    }

    return {
      content: [
        {
          type: "text" as const,
          text: `✅ **${issue}** → Done.${comment ? ` Comment: ${comment}` : ""}`,
        },
      ],
    };
  }
);

// ═══════════════════════════════════════════════════════════════════════════════
// SERVER / DEPLOYMENT TOOLS
// ═══════════════════════════════════════════════════════════════════════════════

// ═══ Tool: list_servers ══════════════════════════════════════════════════════

server.tool(
  "list_servers",
  "List all configured deployment servers and their projects",
  {},
  async () => {
    const servers = getServers();
    if (servers.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No servers configured. Set PLANE_SERVERS env var with JSON config.",
          },
        ],
      };
    }

    const lines = servers.map((s) => {
      const projects = Object.entries(s.projects)
        .map(([name, cfg]) => `  - **${name}** → \`${cfg.path}\``)
        .join("\n");
      return `### ${s.name} (\`${s.sshAlias}\`)\n${projects}`;
    });

    return {
      content: [
        {
          type: "text" as const,
          text: `## Deployment Servers\n\n${lines.join("\n\n")}`,
        },
      ],
    };
  }
);

// ═══ Tool: server_exec ═══════════════════════════════════════════════════════

server.tool(
  "server_exec",
  "Execute a shell command on a remote server via SSH. Use for checking logs, status, disk space, docker ps, etc.",
  {
    server_name: z.string().optional().describe("Server name (default: first configured)"),
    command: z.string().describe("Shell command to execute on the server"),
    timeout: z.number().optional().describe("Timeout in seconds (default 120)"),
  },
  async ({ server_name, command, timeout }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    try {
      const { stdout, stderr } = await sshExec(
        srv.sshAlias,
        command,
        (timeout || 120) * 1000
      );
      const output = [stdout, stderr].filter(Boolean).join("\n---STDERR---\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `## Command on ${srv.name}\n\`\`\`\n$ ${command}\n\`\`\`\n\n\`\`\`\n${output.slice(0, 50000)}\n\`\`\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Error executing on ${srv.name}:\n\`\`\`\n${err.message || err}\n${err.stderr || ""}\n\`\`\``,
          },
        ],
      };
    }
  }
);

// ═══ Tool: deploy ════════════════════════════════════════════════════════════

server.tool(
  "deploy",
  "Deploy a project to the server — runs the configured deploy command (docker-compose up, etc.)",
  {
    server_name: z.string().optional().describe("Server name"),
    project_name: z.string().describe("Project name as configured (e.g. 'rakhmanov.studio', 'plane')"),
  },
  async ({ server_name, project_name }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    const proj = srv.projects[project_name];
    if (!proj) {
      const available = Object.keys(srv.projects).join(", ");
      return {
        content: [
          {
            type: "text" as const,
            text: `Project "${project_name}" not found on ${srv.name}. Available: ${available}`,
          },
        ],
      };
    }

    try {
      const { stdout, stderr } = await sshExec(
        srv.sshAlias,
        proj.deploy,
        300_000
      );
      const output = [stdout, stderr].filter(Boolean).join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `✅ Deploy **${project_name}** on ${srv.name} complete.\n\n\`\`\`\n${output.slice(0, 30000)}\n\`\`\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Deploy failed:\n\`\`\`\n${err.message || err}\n${err.stderr || ""}\n\`\`\``,
          },
        ],
      };
    }
  }
);

// ═══ Tool: upload_file ═══════════════════════════════════════════════════════

server.tool(
  "upload_file",
  "Upload a local file to the server via SCP",
  {
    server_name: z.string().optional().describe("Server name"),
    local_path: z.string().describe("Absolute local file path"),
    remote_path: z.string().describe("Absolute remote destination path"),
  },
  async ({ server_name, local_path, remote_path }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    try {
      const { stdout, stderr } = await execFileAsync(
        "scp",
        ["-o", "StrictHostKeyChecking=no", local_path, `${srv.sshAlias}:${remote_path}`],
        { timeout: 120_000 }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `✅ Uploaded \`${local_path}\` → \`${srv.sshAlias}:${remote_path}\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Upload failed: ${err.message || err}`,
          },
        ],
      };
    }
  }
);

// ═══ Tool: download_file ═════════════════════════════════════════════════════

server.tool(
  "download_file",
  "Download a file from the server via SCP",
  {
    server_name: z.string().optional().describe("Server name"),
    remote_path: z.string().describe("Absolute remote file path"),
    local_path: z.string().describe("Absolute local destination path"),
  },
  async ({ server_name, remote_path, local_path }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    try {
      await execFileAsync(
        "scp",
        ["-o", "StrictHostKeyChecking=no", `${srv.sshAlias}:${remote_path}`, local_path],
        { timeout: 120_000 }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `✅ Downloaded \`${srv.sshAlias}:${remote_path}\` → \`${local_path}\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Download failed: ${err.message || err}`,
          },
        ],
      };
    }
  }
);

// ═══ Tool: server_logs ═══════════════════════════════════════════════════════

server.tool(
  "server_logs",
  "Get recent Docker container logs from the server",
  {
    server_name: z.string().optional().describe("Server name"),
    container: z.string().describe("Docker container name or ID"),
    lines: z.number().optional().describe("Number of tail lines (default 100)"),
  },
  async ({ server_name, container, lines }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    try {
      const n = lines || 100;
      const { stdout, stderr } = await sshExec(
        srv.sshAlias,
        `docker logs --tail ${n} ${container} 2>&1`,
        30_000
      );
      const output = (stdout + stderr).slice(-30000);
      return {
        content: [
          {
            type: "text" as const,
            text: `## Logs: ${container} (last ${n} lines)\n\n\`\`\`\n${output}\n\`\`\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Error: ${err.message || err}`,
          },
        ],
      };
    }
  }
);

// ═══ Tool: sync_project ══════════════════════════════════════════════════════

server.tool(
  "sync_project",
  "Sync local project directory to the server via rsync (uploads changed files)",
  {
    server_name: z.string().optional().describe("Server name"),
    project_name: z.string().describe("Project name as configured"),
    local_dir: z.string().describe("Local project directory to sync from"),
    dry_run: z.boolean().optional().describe("Preview changes without applying (default false)"),
  },
  async ({ server_name, project_name, local_dir, dry_run }) => {
    const srv = getServer(server_name);
    if (!srv)
      return {
        content: [{ type: "text" as const, text: "Server not found." }],
      };

    const proj = srv.projects[project_name];
    if (!proj) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Project "${project_name}" not found on server.`,
          },
        ],
      };
    }

    const args = [
      "-avz",
      "--delete",
      "--exclude", "node_modules",
      "--exclude", ".next",
      "--exclude", ".git",
      "--exclude", "dist",
      "-e", "ssh -o StrictHostKeyChecking=no",
    ];
    if (dry_run) args.push("--dry-run");

    const src = local_dir.endsWith("/") ? local_dir : local_dir + "/";
    args.push(src, `${srv.sshAlias}:${proj.path}/`);

    try {
      const { stdout, stderr } = await execFileAsync("rsync", args, {
        timeout: 300_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      const label = dry_run ? "DRY RUN" : "SYNCED";
      return {
        content: [
          {
            type: "text" as const,
            text: `✅ ${label}: \`${src}\` → \`${srv.sshAlias}:${proj.path}/\`\n\n\`\`\`\n${stdout.slice(0, 30000)}\n\`\`\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Rsync failed: ${err.message || err}\n${err.stderr || ""}`,
          },
        ],
      };
    }
  }
);

// ═══ Tool: deploy_for_issue ═══════════════════════════════════════════════════

server.tool(
  "deploy_for_issue",
  "Auto-deploy the correct server/project for a Plane issue. Uses PLANE_PROJECT_MAP to determine which server and project to deploy based on the issue's project identifier.",
  {
    issue: z.string().describe("Issue identifier like POTOK-4"),
  },
  async ({ issue }) => {
    const match = issue.match(/^([A-Z0-9]+)-(\d+)$/);
    if (!match) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Cannot parse issue identifier "${issue}". Expected format: PROJECT-123`,
          },
        ],
      };
    }

    const [, projIdent] = match;
    const mapping = getServerForPlaneProject(projIdent);
    if (!mapping) {
      const map = getProjectMap();
      const available = Object.keys(map).join(", ") || "(none configured)";
      return {
        content: [
          {
            type: "text" as const,
            text: `No server mapping found for project **${projIdent}**.\n\nConfigured mappings: ${available}\n\nAdd mapping in PLANE_PROJECT_MAP env var.`,
          },
        ],
      };
    }

    try {
      const { stdout, stderr } = await sshExec(
        mapping.server.sshAlias,
        mapping.project.deploy,
        300_000
      );
      const output = [stdout, stderr].filter(Boolean).join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `✅ Deployed **${mapping.projectName}** on **${mapping.server.name}** (for ${issue})\n\n\`\`\`\n${output.slice(0, 30000)}\n\`\`\``,
          },
        ],
      };
    } catch (err: any) {
      return {
        content: [
          {
            type: "text" as const,
            text: `❌ Deploy failed: ${err.message || err}\n${err.stderr || ""}`,
          },
        ],
      };
    }
  }
);

// ─── Helper: resolve project identifier → { id, identifier } ────────────────

const projectCache = new Map<string, { id: string; identifier: string }[]>();

async function resolveProjectId(
  ws: WorkspaceConfig,
  project: string
): Promise<{ id: string; identifier: string } | null> {
  const cacheKey = ws.slug;
  if (!projectCache.has(cacheKey)) {
    const data: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/`,
      ws.apiKey
    );
    projectCache.set(
      cacheKey,
      (data.results || []).map((p: any) => ({
        id: p.id,
        identifier: p.identifier,
      }))
    );
  }
  const projects = projectCache.get(cacheKey)!;
  // Match by identifier or UUID
  return (
    projects.find(
      (p) =>
        p.identifier.toLowerCase() === project.toLowerCase() ||
        p.id === project
    ) || null
  );
}

// ─── Helper: resolve issue identifier → { projectId, issueId } ──────────────

async function resolveIssue(
  ws: WorkspaceConfig,
  issue: string,
  project?: string
): Promise<{ projectId: string; issueId: string } | null> {
  const match = issue.match(/^([A-Z0-9]+)-(\d+)$/);
  if (match) {
    const [, projIdent, seqId] = match;
    const proj = await resolveProjectId(ws, projIdent);
    if (!proj) return null;

    const data: any = await planeGet(
      `/api/v1/workspaces/${ws.slug}/projects/${proj.id}/issues/?search=${seqId}`,
      ws.apiKey
    );
    const found = (data.results || []).find(
      (i: any) => String(i.sequence_id) === seqId
    );
    if (!found) return null;
    return { projectId: proj.id, issueId: found.id };
  }

  // UUID-based
  if (project) {
    const proj = await resolveProjectId(ws, project);
    if (proj) return { projectId: proj.id, issueId: issue };
  }
  return null;
}

// ─── Start server ────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
