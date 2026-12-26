export async function onRequestGet(context) {
  const { id } = context.params;
  const html = await context.env.COMMUNITY_GAMES.get(`community:game:${id}`);

  if (!html) {
    return new Response('游戏不存在', { status: 404 });
  }

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html;charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
