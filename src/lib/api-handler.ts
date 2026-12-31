import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";
import { checkCsrfOrigin } from "./csrf-guard";
import { PingufunkError } from "./errors";
import { describeError, logger, sanitizeCorrelationToken, withLogCorrelation } from "./logger";
import { observeHttpRequest } from "./metrics";
import { writesEnabled } from "./write-gate";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const DEFAULT_MAINTENANCE_MESSAGE =
  "Wartungsmodus aktiv: Schreibvorgänge sind deaktiviert (PINGUFUNK_WRITES_ENABLED=0).";

interface ApiHandlerOptions<
  TQuery extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
> {
  readonly scope: string;
  readonly csrf?: boolean;
  readonly requireWrites?: boolean;
  readonly querySchema?: TQuery;
  readonly bodySchema?: TBody;
  readonly invalidBodyMessage?: string;
  readonly invalidQueryMessage?: string;
  readonly maintenanceMessage?: string;
  readonly errorMessage?: string;
  readonly errorStatus?: number;
  readonly includeStatusFalse?: boolean;
}

type InferOrUndefined<T> = T extends z.ZodType ? z.infer<T> : undefined;

interface ApiHandlerContext<TQuery, TBody, TContext = undefined> {
  readonly request: NextRequest;
  readonly query: InferOrUndefined<TQuery>;
  readonly body: InferOrUndefined<TBody>;
  readonly context: TContext;
}

function formatZodIssue(error: z.ZodError, fallback: string): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  return `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message || fallback}`;
}

function jsonError(error: string, status: number, includeStatusFalse?: boolean): NextResponse {
  return NextResponse.json(includeStatusFalse ? { status: false, error } : { error }, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

/**
 * Declarative wrapper for internal Web-UI API routes: CSRF (403), write-gate (503),
 * Zod query/body validation (400), `Cache-Control: no-store`, typed `PingufunkError`
 * mapping, and redacted error logging. External protocol/SSE/health routes stay outside.
 */
export function withApiHandler<
  TQuery extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
>(
  options: ApiHandlerOptions<TQuery, TBody>,
  handler: (ctx: ApiHandlerContext<TQuery, TBody, undefined>) => Promise<NextResponse>
): (request?: NextRequest) => Promise<NextResponse>;
export function withApiHandler<
  TContext,
  TQuery extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
>(
  options: ApiHandlerOptions<TQuery, TBody>,
  handler: (ctx: ApiHandlerContext<TQuery, TBody, TContext>) => Promise<NextResponse>
): (request: NextRequest, context: TContext) => Promise<NextResponse>;
export function withApiHandler<
  TQuery extends z.ZodType | undefined = undefined,
  TBody extends z.ZodType | undefined = undefined,
  TContext = undefined,
>(
  options: ApiHandlerOptions<TQuery, TBody>,
  handler: (ctx: ApiHandlerContext<TQuery, TBody, TContext>) => Promise<NextResponse>
): (request?: NextRequest, context?: TContext) => Promise<NextResponse> {
  const fail = (msg: string, status: number) => jsonError(msg, status, options.includeStatusFalse);

  return async (request?: NextRequest, context?: TContext): Promise<NextResponse> => {
    const startedAt = performance.now();
    const requestId =
      sanitizeCorrelationToken(request?.headers.get("x-request-id")) ?? randomUUID();

    return withLogCorrelation({ requestId }, async () => {
      const recordAndReturn = (response: NextResponse): NextResponse => {
        observeHttpRequest({
          surface: "api",
          action: options.scope,
          status: response.status,
          durationMs: performance.now() - startedAt,
        });
        return response;
      };

      if (options.csrf) {
        if (!request) return recordAndReturn(fail("Anfragekontext fehlt.", 400));
        const csrfBlocked = await checkCsrfOrigin(request);
        if (csrfBlocked) {
          csrfBlocked.headers.set("Cache-Control", "no-store");
          return recordAndReturn(csrfBlocked);
        }
      }
      if (options.requireWrites && !writesEnabled()) {
        return recordAndReturn(
          fail(options.maintenanceMessage ?? DEFAULT_MAINTENANCE_MESSAGE, 503)
        );
      }

      let query = undefined as InferOrUndefined<TQuery>;
      if (options.querySchema) {
        if (!request) return recordAndReturn(fail("Ungültige Abfrageparameter.", 400));
        const parsed = options.querySchema.safeParse(
          Object.fromEntries(request.nextUrl.searchParams.entries())
        );
        if (!parsed.success) {
          return recordAndReturn(
            fail(
              formatZodIssue(
                parsed.error,
                options.invalidQueryMessage ?? "Ungültige Abfrageparameter."
              ),
              400
            )
          );
        }
        query = parsed.data as InferOrUndefined<TQuery>;
      }

      let body = undefined as InferOrUndefined<TBody>;
      if (options.bodySchema) {
        if (!request) {
          return recordAndReturn(fail(options.invalidBodyMessage ?? "Ungültiger JSON-Body.", 400));
        }
        let rawBody: unknown;
        try {
          rawBody = await request.json();
        } catch {
          return recordAndReturn(fail(options.invalidBodyMessage ?? "Ungültiger JSON-Body.", 400));
        }
        const parsed = options.bodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return recordAndReturn(fail(formatZodIssue(parsed.error, "Ungültige Anfrage."), 400));
        }
        body = parsed.data as InferOrUndefined<TBody>;
      }

      try {
        const response = await handler({
          request: request as NextRequest,
          query,
          body,
          context: context as TContext,
        });
        response.headers.set("Cache-Control", "no-store");
        return recordAndReturn(response);
      } catch (error) {
        if (error instanceof PingufunkError) {
          if (error.httpStatus >= 500) {
            logger.error(options.scope, error.message, describeError(error));
          }
          return recordAndReturn(fail(error.safeMessage, error.httpStatus));
        }
        logger.error(
          options.scope,
          options.errorMessage ?? "API request failed",
          describeError(error)
        );
        return recordAndReturn(
          fail(options.errorMessage ?? "Anfrage fehlgeschlagen.", options.errorStatus ?? 500)
        );
      }
    });
  };
}
