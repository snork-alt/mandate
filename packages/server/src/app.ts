import Fastify, { type FastifyInstance } from 'fastify';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import type { HealthResponse } from '@mandate/shared';

export interface BuildAppOptions {
  /** Liveness payload (the default project's data dir and remote). */
  health: () => Promise<HealthResponse>;
  logger?: boolean;
  /** Also append every log line to this file (dev: `<home>/logs/server.log`; `MANDATE_LOG_FILE` overrides). */
  logFile?: string;
}

/**
 * The HTTP server: MCP (`/p/<id>/mcp`, `/mcp`, mounted by `registerMcp`) is the only data interface; `/health` is a
 * bare liveness check; `/auth/*` and `/ui/*` serve the web UI's sign-in and project administration.
 */
export function buildApp({ health, logger = false, logFile }: BuildAppOptions): FastifyInstance {
  const app = Fastify({ logger: logger ? loggerOptions(logFile ? teeToFile(logFile) : undefined) : false });
  app.get('/health', health);
  return app;
}

/** Path of a request URL for logs: no query string, upload tokens redacted. */
export const logUrl = (url: string) => url.split('?')[0]!.replace(/\/uploads\/[^/]+/, '/uploads/***');

/** Request logs never include query strings (the OAuth callback carries `code` / `state`) or headers (keys, cookies). */
export function loggerOptions(stream?: { write(line: string): void }) {
  return {
    level: 'info',
    serializers: { req: (req: { method: string; url: string; hostname?: string }) => ({ method: req.method, url: logUrl(req.url), hostname: req.hostname }) },
    ...(stream ? { stream } : {}),
  };
}

const LOG_FILE_MAX = 20 * 1024 * 1024;

/** A log stream that writes to stdout and appends to `file` (rotated to `<file>.1` past 20 MB; write errors never throw). */
export function teeToFile(file: string): { write(line: string): void } {
  let size = 0;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    size = statSync(file).size;
  } catch {
    size = 0;
  }
  let broken = false;
  return {
    write(line: string) {
      process.stdout.write(line);
      if (broken) return;
      try {
        if (size + line.length > LOG_FILE_MAX) {
          renameSync(file, `${file}.1`);
          size = 0;
        }
        appendFileSync(file, line);
        size += line.length;
      } catch {
        broken = true; // the file log is best effort: stdout keeps working
      }
    },
  };
}
