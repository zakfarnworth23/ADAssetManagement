import type { APIRoute } from 'astro';
import { requestRefresh } from '../lib/agent.ts';
import { FormError, getAsset } from '../lib/assets.ts';

/** Ask one device for its details again or, with no tag, everything. */
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const tag = String((await request.formData()).get('tag') ?? '');
  if (!tag) {
    await requestRefresh(null, locals.user);
    return redirect('/?refreshing=1', 303);
  }
  const asset = await getAsset(tag);
  if (!asset) return new Response('There is no asset with that tag.', { status: 404 });
  if (!asset.hostname) return new Response('This asset has no computer name.', { status: 400 });
  try {
    await requestRefresh(asset.hostname, locals.user);
  } catch (error) {
    if (error instanceof FormError) return new Response(error.message, { status: 400 });
    throw error;
  }
  return redirect(`/assets/${encodeURIComponent(asset.tag)}`, 303);
};
