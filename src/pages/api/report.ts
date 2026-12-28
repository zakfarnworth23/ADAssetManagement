import { gunzipSync } from 'node:zlib';
import type { APIRoute } from 'astro';
import { checkAgentToken, ReportError, saveInventory, saveReport } from '../../lib/agent.ts';

const MAX_SIZE = 40 * 1024 * 1024;

/** The body is gzipped JSON. Vercel accepts at most 4.5 MB, which is room for tens of thousands of people. */
export const POST: APIRoute = async ({ request }) => {
  if (!(await checkAgentToken(request.headers.get('authorization')))) {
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
    // The agent sends one of two things: hardware details, or everyone in Active Directory.
    if (report?.items) return Response.json(await saveInventory(report.items));
    const { people, computers } = await saveReport(report ?? {});
    return Response.json({ people, computers });
  } catch (error) {
    if (error instanceof ReportError) return Response.json({ error: error.message }, { status: 422 });
    throw error;
  }
};
