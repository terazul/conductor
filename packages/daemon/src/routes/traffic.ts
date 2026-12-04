import type { FastifyInstance } from 'fastify';
import type { TrafficHistory } from '@conductor/shared';
import { openDb, rows, type Db } from '../db/index.js';

const MINUTE = 60_000;
const MINUTES = 60;

export function trafficHistory(db: Db, now = Date.now()): TrafficHistory {
  const end = Math.floor(now / MINUTE) * MINUTE + MINUTE;
  const start = end - MINUTES * MINUTE;
  const points = rows<TrafficHistory['points'][number]>(db.prepare(`
    SELECT (unixepoch(e.ts) / 60) * 60000 AS minute,
           CASE WHEN e.kind IN ('usage', 'api_retry', 'status')
             THEN coalesce(json_extract(e.payload, '$.traffic.provider'), a.provider, 'unknown')
             ELSE NULL END AS provider,
           sum(coalesce(json_extract(e.payload, '$.traffic.input'), 0)) AS input,
           sum(coalesce(json_extract(e.payload, '$.traffic.output'), 0)) AS output,
           sum(e.kind = 'usage') AS reports,
           sum(e.kind IN ('api_retry', 'status')) AS retries,
           sum(e.kind = 'user_text') AS messages,
           sum(e.kind = 'text') AS replies,
           sum(e.kind = 'tool_start') AS tools,
           sum(e.kind = 'request') AS requests
    FROM events e LEFT JOIN agents a ON a.id = e.agent_id
    WHERE e.ts >= ? AND e.ts < ?
      AND (e.kind IN ('usage', 'api_retry', 'user_text', 'text', 'tool_start', 'request')
           OR (e.kind = 'status' AND json_type(e.payload, '$.retry') = 'object'))
    GROUP BY 1, 2
    ORDER BY minute, provider
  `).all(new Date(start).toISOString(), new Date(now + 1).toISOString()));
  return { start, end, points };
}

export default async function trafficRoutes(app: FastifyInstance): Promise<void> {
  const db = openDb();
  app.get('/api/diagnostics/traffic', async () => trafficHistory(db));
}
