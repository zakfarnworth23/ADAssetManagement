import { gunzipSync } from 'node:zlib';
import type { APIRoute } from 'astro';
import { answerPoll, ReportError, saveInventory, saveReport, whoSent } from '../../lib/agent.ts';

const MAX_SIZE = 40 * 1024 * 1024;

/** The body is gzipped JSON. Vercel accepts at most 4.5 MB, which is room for tens of thousands of people. */
export const POST: APIRoute = async ({ request }) => {
  const sender = await whoSent(request.headers.get('authorization'));
  if (!sender) {
    return Response.json({ error: 'The agent token is not valid.' }, { status: 401 });
  }
  let report;
  try {
    const body = Buffer.from(await request.arrayBuffer());
    report = JSON.parse(gunzipSync(body, { maxOutputLength: MAX_SIZE }).toString('utf8'));
  } catch {
    return Response.json({ error: 'The report could not be read.' }, { status: 400 });
  }
  try {
    // Each token can do only its own job.
    if (sender === 'inbox') return Response.json(await saveInventory(report?.items));
    if (report?.poll) return Response.json(await answerPoll(report.roles));
    const { people, computers } = await saveReport(report ?? {});
    return Response.json({ people, computers });
  } catch (error) {
    if (error instanceof ReportError) return Response.json({ error: error.message }, { status: 422 });
    throw error;
  }
};
