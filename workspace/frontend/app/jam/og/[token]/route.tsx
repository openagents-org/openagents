import { ImageResponse } from 'next/og';
import { fetchJamCard } from '@/components/jam/jam-metadata';

/**
 * The image in a published jam's link preview: the owner's cover image, or a card drawn from
 * its title, its agent and who shared it.
 * Any other jam is sent to the image all jams share.
 */
export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const card = await fetchJamCard(token, { avatar: true });
  if (!card) return Response.redirect(new URL('/jam-og.png?v=2', request.url), 302);
  // The owner's own cover image replaces the drawn card.
  if (card.cover && /^https:\/\//.test(card.cover)) return Response.redirect(card.cover, 302);
  const title = card.title.length > 90 ? `${card.title.slice(0, 88)}…` : card.title;
  const initial = Array.from(card.owner.trim())[0]?.toUpperCase() ?? '?';
  const logo = new URL('/jam-logo-icon.png', request.url).toString();
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: 64, background: '#fafaf9', color: '#1c1917' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 30, color: '#57534e' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={logo} width={44} height={44} alt="" />
          <span style={{ fontWeight: 700, color: '#1c1917', letterSpacing: -1 }}>Jam</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div style={{ display: 'flex', fontSize: title.length > 48 ? 60 : 76, fontWeight: 700, lineHeight: 1.1, letterSpacing: -1.5 }}>{title}</div>
          {card.agent && <div style={{ display: 'flex', fontSize: 34, color: '#57534e' }}>{`Agent: ${card.agent}`}</div>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18, fontSize: 32 }}>
            {card.ownerAvatar
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={card.ownerAvatar} width={64} height={64} alt="" style={{ borderRadius: 32 }} />
              : <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 64, height: 64, borderRadius: 32, background: '#e7e5e4', fontSize: 30, fontWeight: 700 }}>{initial}</div>}
            <span>{card.owner}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', padding: '14px 28px', borderRadius: 999, background: '#1c1917', color: '#fafaf9', fontSize: 28, fontWeight: 600 }}>Fork this agent</div>
        </div>
      </div>
    ),
    { width: 1200, height: 630, headers: { 'Cache-Control': 'public, max-age=300, s-maxage=300' } },
  );
}
