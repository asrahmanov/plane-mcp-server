# Plane MCP Server

MCP server for connecting Cursor to Plane tasks.

## Install

```bash
npm install
npm run build
```

## Runtime

The server reads configuration from environment variables:

- `PLANE_URL`
- `PLANE_WORKSPACES`
- `PLANE_PROJECT_MAP`
- `PLANE_SERVERS`

Do not commit Plane API tokens.
