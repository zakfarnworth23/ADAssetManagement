import type { APIRoute } from 'astro';
import { can } from '../lib/auth.ts';
import { saveColumns } from '../lib/columns.ts';

/** Save which columns this person sees on the Assets page. An empty choice goes back to the usual ones. */
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const form = await request.formData();
  const keys = form.get('action') === 'reset' ? [] : form.getAll('column').map(String);
  await saveColumns(locals.user, keys, can(locals.user, 'Technician'));
  // Only the search and filters are passed back, never an address.
  const back = String(form.get('back') ?? '').slice(0, 1000);
  return redirect(`/assets?${new URLSearchParams(back)}`, 303);
};
