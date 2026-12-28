import type { APIRoute } from 'astro';
import { startRemoteControl } from '../../lib/agent.ts';
import { FormError } from '../../lib/assets.ts';

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const { computer, mac } = await request.json();
    return Response.json(await startRemoteControl(Number(computer), mac === true, locals.user));
  } catch (error) {
    if (error instanceof FormError || error instanceof SyntaxError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
};
