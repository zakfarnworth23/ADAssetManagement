import type { APIRoute } from 'astro';
import { AGENT_COMMAND } from '../lib/updates.ts';

/**
 * This used to install the agent. A domain controller should never run code from the app server, so it
 * now only says where to get it, for anyone who still has the old command.
 */
export const GET: APIRoute = () =>
  new Response(`Write-Host 'The agent no longer comes from this server, so that a break-in here could not reach your domain controller. Run this instead:' -ForegroundColor Yellow\nWrite-Host '  ${AGENT_COMMAND}'\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
